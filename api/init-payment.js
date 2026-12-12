// ══════════════════════════════════════════════════════════════════
//  /api/init-payment   (used by the D-Swift Mall Android app)
//
//  The app can't run Paystack's browser popup, so it asks this function
//  to open a Paystack payment instead. Secret keys stay here on Vercel.
//
//   1. Checks who is paying from their Supabase login token (never
//      trusts an email or user id sent by the app).
//   2. Looks up every product's REAL price in the database and adds up
//      the total itself (never trusts a price sent by the app).
//   3. Asks Paystack to start a transaction and returns its checkout
//      link. The app shows that page, then calls /api/verify-payment
//      with the reference, exactly like the website does.
//
//  Uses the same Vercel environment variables as verify-payment.js:
//  PAYSTACK_SECRET_KEY, SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY.
//  Optional: PAYSTACK_SUBACCOUNT_CODE — the subaccount to split payments with
//  (defaults to the one the website uses). Set it to  none  to send the
//  whole payment to your main Paystack account with no split.
// ══════════════════════════════════════════════════════════════════

const SITE_URL = 'https://dswiftmall.com';
const DEFAULT_SUBACCOUNT = 'ACCT_bcmgyjd7iuai8pb';

export default async function handler(req, res) {
    if (req.method !== 'POST') {
        return res.status(405).json({ error: 'Method not allowed' });
    }

    const PAYSTACK_SECRET_KEY   = process.env.PAYSTACK_SECRET_KEY;
    const SUPABASE_URL          = process.env.SUPABASE_URL;
    const SUPABASE_SERVICE_ROLE = process.env.SUPABASE_SERVICE_ROLE_KEY;
    const SUB_SETTING           = (process.env.PAYSTACK_SUBACCOUNT_CODE ?? DEFAULT_SUBACCOUNT).trim();
    const SUBACCOUNT            = SUB_SETTING.toLowerCase() === 'none' ? '' : SUB_SETTING;

    if (!PAYSTACK_SECRET_KEY || !SUPABASE_URL || !SUPABASE_SERVICE_ROLE) {
        console.error('init-payment: missing environment variables.');
        return res.status(500).json({ error: 'Server misconfigured.' });
    }

    // ── 1. Who is paying? ──
    const auth = req.headers.authorization || '';
    const token = auth.startsWith('Bearer ') ? auth.slice(7) : '';
    if (!token) return res.status(401).json({ error: 'Please log in to check out.' });

    let user;
    try {
        const userRes = await fetch(`${SUPABASE_URL}/auth/v1/user`, {
            headers: { apikey: SUPABASE_SERVICE_ROLE, Authorization: `Bearer ${token}` },
        });
        if (!userRes.ok) return res.status(401).json({ error: 'Your login has expired. Please log in again.' });
        user = await userRes.json();
    } catch (err) {
        console.error('init-payment auth error:', err);
        return res.status(502).json({ error: 'Could not check your login. Try again.' });
    }
    if (!user?.id || !user?.email) {
        return res.status(401).json({ error: 'Your account has no email address.' });
    }

    // ── 2. Validate the cart and price it from the database ──
    const { items } = req.body || {};
    if (!Array.isArray(items) || items.length === 0 || items.length > 50) {
        return res.status(400).json({ error: 'Your cart is empty.' });
    }
    for (const i of items) {
        if (!Number.isInteger(i?.id) || !Number.isInteger(i?.qty) || i.qty < 1 || i.qty > 99) {
            return res.status(400).json({ error: 'Invalid cart item.' });
        }
    }

    try {
        const ids = [...new Set(items.map(i => i.id))].join(',');
        const prodRes = await fetch(
            `${SUPABASE_URL}/rest/v1/products?id=in.(${ids})&select=id,name,price`,
            { headers: { apikey: SUPABASE_SERVICE_ROLE, Authorization: `Bearer ${SUPABASE_SERVICE_ROLE}` } }
        );
        if (!prodRes.ok) throw new Error(`products lookup failed: ${prodRes.status}`);
        const products = new Map((await prodRes.json()).map(p => [p.id, p]));

        let totalGHS = 0;
        const lines = [];
        for (const i of items) {
            const p = products.get(i.id);
            if (!p) return res.status(400).json({ error: 'A product in your cart is no longer available. Remove it and try again.' });
            totalGHS += parseFloat(p.price) * i.qty;
            lines.push(`${p.name} x${i.qty}`);
        }
        const amount = Math.round(totalGHS * 100); // pesewas
        if (amount < 100) return res.status(400).json({ error: 'Order total is too small.' });

        // ── 3. Start the Paystack transaction ──
        const reference   = `DSWIFTMALL-${Date.now()}-${Math.random().toString(36).slice(2, 8).toUpperCase()}`;
        const callbackUrl = `${SITE_URL}/payment-complete.html`;
        const body = {
            email: user.email,
            amount,
            currency: 'GHS',
            reference,
            callback_url: callbackUrl,
            metadata: {
                buyer_id: user.id,
                source: 'android-app',
                custom_fields: [
                    { display_name: 'Items', variable_name: 'items', value: lines.join(', ').slice(0, 500) },
                ],
            },
        };
        if (SUBACCOUNT) body.subaccount = SUBACCOUNT;

        const psRes = await fetch('https://api.paystack.co/transaction/initialize', {
            method: 'POST',
            headers: { Authorization: `Bearer ${PAYSTACK_SECRET_KEY}`, 'Content-Type': 'application/json' },
            body: JSON.stringify(body),
        });
        const ps = await psRes.json();
        if (!psRes.ok || !ps.status || !ps.data?.authorization_url) {
            console.error('Paystack initialize failed:', ps);
            return res.status(502).json({ error: 'Could not open the payment page. Please try again.' });
        }

        return res.status(200).json({
            authorizationUrl: ps.data.authorization_url,
            reference: ps.data.reference || reference,
            callbackUrl,
            amount: totalGHS,
        });
    } catch (err) {
        console.error('init-payment error:', err);
        return res.status(500).json({ error: 'Unexpected server error.' });
    }
}
