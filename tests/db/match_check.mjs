import { PGlite } from '@electric-sql/pglite';
import { uuid_ossp } from '@electric-sql/pglite/contrib/uuid_ossp';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

const MIG = fileURLToPath(new URL('../../supabase/migrations/', import.meta.url));
const db = await PGlite.create({ extensions: { uuid_ossp } });
const run = async (sql, params) => (await db.query(sql, params)).rows;
const ignore = (p) => p.catch(() => {});

const stubs = [
  'CREATE SCHEMA IF NOT EXISTS auth',
  'CREATE TABLE IF NOT EXISTS auth.users (id uuid PRIMARY KEY)',
  "CREATE OR REPLACE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS $$ SELECT nullif(current_setting('request.jwt.claim.sub', true), '')::uuid $$",
  "CREATE OR REPLACE FUNCTION auth.role() RETURNS text LANGUAGE sql STABLE AS $$ SELECT 'authenticated'::text $$",
  'CREATE ROLE authenticated',
  'CREATE ROLE anon',
];
await ignore(db.exec('CREATE EXTENSION IF NOT EXISTS "uuid-ossp"'));
for (const s of stubs) await ignore(db.exec(s));

for (const f of fs.readdirSync(MIG).filter((x) => x.endsWith('.sql')).sort()) {
  if (f.startsWith('003_')) continue; // demo seed data needs real auth users
  const sql = fs
    .readFileSync(`${MIG}/${f}`, 'utf8')
    .replace(/CREATE EXTENSION[^;]*pg_trgm[^;]*;/g, '')
    .replace(/gin_trgm_ops/g, '');
  try {
    await db.exec(sql);
  } catch (e) {
    await ignore(db.exec('ROLLBACK'));
    console.log('migration failed:', f, String(e.message).slice(0, 120));
  }
}

const results = [];
const check = (name, ok, detail = '') => {
  results.push({ name, ok });
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name} ${detail}`);
};

// Properties: P1 has the phone, P2 shares the county and APN with the parcel of contact c-apn.
const p1 = (await db.query(`INSERT INTO properties (internal_id, source, state, county, apn_raw, owner_name_key) VALUES ('MATCH-P1','land_portal','FL','Hardee','11-22-33','smith|john') RETURNING id`)).rows[0].id;
const p2 = (await db.query(`INSERT INTO properties (internal_id, source, state, county, apn_raw, owner_name_key) VALUES ('MATCH-P2','land_portal','FL','Rusk','44-55-66','jones|ann') RETURNING id`)).rows[0].id;
const phoneId = (await db.query(`INSERT INTO phone_numbers (phone_number) VALUES ('8135550123') RETURNING id`)).rows[0].id;
await db.query(`INSERT INTO property_phones (property_id, phone_number_id, position) VALUES ($1, $2, 1)`, [p1, phoneId]);
await db.query(`INSERT INTO smartercontact_conversations (contact_id, account_id, name, phone) VALUES ('c-phone', 'primary', 'Phone Owner', '8135550123'), ('c-apn', 'primary', 'Parcel Owner', NULL)`);
await db.query(`INSERT INTO conversation_parcels (contact_id, apn, county, state) VALUES ('c-apn', '44-55-66', 'Rusk', 'FL')`);

const linksOf = async () => JSON.stringify((await db.query(`SELECT contact_id, property_id, basis FROM sc_conversation_properties ORDER BY contact_id, basis`)).rows.map((r) => [r.contact_id, r.property_id, r.basis]));
const convOf = async (id) => (await db.query(`SELECT property_id, property_count FROM smartercontact_conversations WHERE contact_id = $1`, [id])).rows[0];

const first = (await db.query(`SELECT sc_match_conversations() AS n`)).rows[0].n;
const linksAfterFirst = await linksOf();
check('first run links the phone and the parcel', first === 2 && linksAfterFirst.includes('"phone"') === false, `matched=${first}`);
const phoneConv = await convOf('c-phone');
check('conversation carries its matched property and count', phoneConv.property_id === p1 && phoneConv.property_count === 1, JSON.stringify(phoneConv));

const second = (await db.query(`SELECT sc_match_conversations() AS n`)).rows[0].n;
check('second run gives the same result', second === first && (await linksOf()) === linksAfterFirst, `matched=${second}`);

await db.query(`DELETE FROM property_phones WHERE property_id = $1`, [p1]);
const third = (await db.query(`SELECT sc_match_conversations() AS n`)).rows[0].n;
const phoneConvAfter = await convOf('c-phone');
const phoneLinks = (await db.query(`SELECT count(*)::int AS n FROM sc_conversation_properties WHERE contact_id = 'c-phone'`)).rows[0].n;
check('removed phone link is removed on the next run', phoneLinks === 0 && phoneConvAfter.property_id === null && phoneConvAfter.property_count === 0, JSON.stringify(phoneConvAfter));
check('parcel link is kept when the phone link goes', third === 1, `matched=${third}`);

const failCount = results.filter((r) => !r.ok).length;
console.log(`\nMatching: ${results.length - failCount} passed, ${failCount} failed`);
await db.close();
process.exit(failCount ? 1 : 0);
