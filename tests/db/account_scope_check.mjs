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

// Two SmarterContact accounts, two users: Zee (marketing, assigned to Zee only), Admin, and a read-only user.
const ZEE = '33333333-3333-3333-3333-333333333333';
const ADMIN = '44444444-4444-4444-4444-444444444444';
const READER = '55555555-5555-5555-5555-555555555555';
await db.exec(`INSERT INTO auth.users (id) VALUES ('${ZEE}'), ('${ADMIN}'), ('${READER}')`);
await db.exec(`INSERT INTO profiles (id, role, email) VALUES
  ('${ZEE}', 'marketing_user', 'zee@test.local'),
  ('${ADMIN}', 'admin', 'admin@test.local'),
  ('${READER}', 'read_only', 'reader@test.local')`);
await db.exec(`INSERT INTO sc_accounts (id, label, client_id, client_secret, enabled) VALUES
  ('primary', 'Primary account', 'c', 's', true), ('acc-zee', 'Zee', 'c2', 's2', true)`);
await db.exec(`INSERT INTO user_sc_accounts (user_id, account_id) VALUES ('${ZEE}', 'acc-zee')`);
await db.exec(`INSERT INTO smartercontact_conversations (contact_id, account_id, name) VALUES
  ('c-main', 'primary', 'Main Owner'), ('c-zee', 'acc-zee', 'Zee Owner')`);
await db.exec(`INSERT INTO smartercontact_messages (message_id, contact_id, direction, type, content, created_at) VALUES
  ('m-main', 'c-main', 'outgoing', 'sms', 'main text', now()), ('m-zee', 'c-zee', 'outgoing', 'sms', 'zee text', now())`);
const propMain = (await db.query(`INSERT INTO properties (internal_id, source, state, county) VALUES ('ACC-MAIN','land_portal','FL','Hardee') RETURNING id`)).rows[0].id;
const propZee = (await db.query(`INSERT INTO properties (internal_id, source, state, county) VALUES ('ACC-ZEE','land_portal','FL','Hardee') RETURNING id`)).rows[0].id;
await db.query(`INSERT INTO sc_conversation_properties (contact_id, property_id, basis) VALUES ('c-main', $1, 'property'), ('c-zee', $2, 'property')`, [propMain, propZee]);
await db.exec(`INSERT INTO conversation_notes (contact_id, body, author_id) VALUES ('c-main', 'main note', '${ADMIN}'), ('c-zee', 'zee note', '${ZEE}')`);
await db.exec(`INSERT INTO conversation_fields (contact_id, data) VALUES ('c-main', '{"bed":"3"}'), ('c-zee', '{"bed":"2"}')`);
for (const t of ['conversation_notes', 'conversation_fields']) await db.exec(`GRANT SELECT, INSERT, UPDATE ON ${t} TO authenticated`);
await db.query(`INSERT INTO properties (internal_id, source, state, county) VALUES ('ACC-FREE','land_portal','FL','Hardee')`);
await db.query(`INSERT INTO property_follow_ups (property_id, follow_up_on) SELECT id, '2026-12-01' FROM properties WHERE internal_id IN ('ACC-MAIN','ACC-ZEE','ACC-FREE')`);
await db.query(`INSERT INTO opt_outs (phone_number, property_id) SELECT '+15550000001', id FROM properties WHERE internal_id = 'ACC-MAIN'`);
await db.query(`INSERT INTO opt_outs (phone_number, property_id) VALUES ('+15550000002', NULL)`);
for (const t of ['smartercontact_conversations', 'smartercontact_messages', 'sc_conversation_properties', 'properties', 'property_owners', 'property_identifiers', 'property_phones', 'dataset_records', 'property_follow_ups', 'opt_outs']) {
  await db.exec(`GRANT SELECT ON ${t} TO authenticated`);
}

async function visibleAs(user, sql) {
  await db.exec('SET ROLE authenticated');
  await db.exec(`SELECT set_config('request.jwt.claim.sub', '${user}', false)`);
  try {
    return (await db.query(sql)).rows.map((r) => r.v);
  } finally {
    await db.exec('RESET ROLE');
  }
}
const conversations = (user) => visibleAs(user, `SELECT contact_id AS v FROM smartercontact_conversations ORDER BY contact_id`);
const messages = (user) => visibleAs(user, `SELECT message_id AS v FROM smartercontact_messages ORDER BY message_id`);
const links = (user) => visibleAs(user, `SELECT contact_id AS v FROM sc_conversation_properties ORDER BY contact_id`);

const zeeConv = await conversations(ZEE);
check('marketing user sees only the conversations of their account', JSON.stringify(zeeConv) === '["c-zee"]', JSON.stringify(zeeConv));
const zeeMsg = await messages(ZEE);
check('marketing user sees only the messages of their account', JSON.stringify(zeeMsg) === '["m-zee"]', JSON.stringify(zeeMsg));
const zeeLinks = await links(ZEE);
check('marketing user sees only the property links of their account', JSON.stringify(zeeLinks) === '["c-zee"]', JSON.stringify(zeeLinks));

const adminConv = await conversations(ADMIN);
check('admin sees every account', adminConv.length === 2, JSON.stringify(adminConv));
const readerConv = await conversations(READER);
check('read-only user sees every account', readerConv.length === 2, JSON.stringify(readerConv));

const notesFor = (user) => visibleAs(user, `SELECT contact_id AS v FROM conversation_notes ORDER BY contact_id`);
const fieldsFor = (user) => visibleAs(user, `SELECT contact_id AS v FROM conversation_fields ORDER BY contact_id`);
const zeeNotes = await notesFor(ZEE);
check('marketing user sees only the notes of their account', JSON.stringify(zeeNotes) === '["c-zee"]', JSON.stringify(zeeNotes));
const zeeFields = await fieldsFor(ZEE);
check('marketing user sees only the fields of their account', JSON.stringify(zeeFields) === '["c-zee"]', JSON.stringify(zeeFields));
const adminNotes = await notesFor(ADMIN);
check('admin sees the notes of every account', adminNotes.length === 2, JSON.stringify(adminNotes));
let blocked = false;
await db.exec('SET ROLE authenticated');
await db.exec(`SELECT set_config('request.jwt.claim.sub', '${ZEE}', false)`);
try {
  await db.query(`INSERT INTO conversation_notes (contact_id, body, author_id) VALUES ('c-main', 'zee note on main', '${ZEE}')`);
} catch (e) {
  blocked = true;
}
await db.exec('RESET ROLE');
check('marketing user cannot add a note to another account', blocked);
const propsFor = (user) => visibleAs(user, `SELECT internal_id AS v FROM properties ORDER BY internal_id`);
const zeeProps = await propsFor(ZEE);
check('marketing user sees only properties linked to their account', JSON.stringify(zeeProps) === '["ACC-ZEE"]', JSON.stringify(zeeProps));
const adminProps = await propsFor(ADMIN);
check('admin sees every property, including unlinked ones', JSON.stringify(adminProps) === '["ACC-FREE","ACC-MAIN","ACC-ZEE"]', JSON.stringify(adminProps));
const readerProps = await propsFor(READER);
check('read-only user sees every property', readerProps.length === 3, JSON.stringify(readerProps));
const followUpsFor = (user) => visibleAs(user, `SELECT p.internal_id AS v FROM property_follow_ups f JOIN properties p ON p.id = f.property_id ORDER BY p.internal_id`);
const zeeFollowUps = await followUpsFor(ZEE);
check('marketing user sees follow-ups only for their account properties', JSON.stringify(zeeFollowUps) === '["ACC-ZEE"]', JSON.stringify(zeeFollowUps));
const adminFollowUps = await followUpsFor(ADMIN);
check('admin sees every follow-up', adminFollowUps.length === 3, JSON.stringify(adminFollowUps));
const optOutsFor = (user) => visibleAs(user, `SELECT phone_number AS v FROM opt_outs ORDER BY phone_number`);
const zeeOptOuts = await optOutsFor(ZEE);
check('marketing user sees phone-only opt-outs and opt-outs on their properties, not others', JSON.stringify(zeeOptOuts) === '["+15550000002"]', JSON.stringify(zeeOptOuts));
const adminOptOuts = await optOutsFor(ADMIN);
check('admin sees every opt-out', adminOptOuts.length === 2, JSON.stringify(adminOptOuts));
const signedOut = await conversations('');
check('signed-out caller sees nothing', signedOut.length === 0, JSON.stringify(signedOut));

const failCount = results.filter((r) => !r.ok).length;
console.log(`\nAccount scope: ${results.length - failCount} passed, ${failCount} failed`);
await db.close();
process.exit(failCount ? 1 : 0);
