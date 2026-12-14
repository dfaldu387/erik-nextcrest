// Smoke test: admin sign-in + role check + one lookup. Prints only counts and match flags, never credentials.
import { checkOwned } from './lib.mjs';
const real = { state: 'AL', county: 'Chilton', apns: ['0706-2300-00-24-004', '9999-NOT-REAL'] };
const out = await checkOwned(real);
console.log(JSON.stringify({ checked: out.checked, owned_count: out.owned_count, flags: out.results.map(r => r.owned) }));
