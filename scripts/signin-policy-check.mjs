#!/usr/bin/env node
// Who may sign in: the domain list, its owner, the gate every request passes, and what saving a
// list does to people already here.
//
//   node scripts/signin-policy-check.mjs

import assert from "node:assert/strict";
import { testStore } from "./test-store.mjs";
import { admitPerson, allowedEmail, domainOf, forgetPolicy, normalizeDomains, readPolicy } from "../functions/src/domains.js";
import { getSignInPolicy, setSignInPolicy } from "../functions/src/signin-policy.js";
import { addMember } from "../functions/src/members.js";

let passed = 0;
const ok = (what) => {
  passed++;
  console.log(`  ✓ ${what}`);
};
const refused = (status, code) => (e) => e.status === status && (!code || e.code === code);

// --- the rule ----------------------------------------------------------------

console.log("the rule");
assert.equal(domainOf("Ann@Acme.COM"), "acme.com");
assert.equal(domainOf("no-at-sign"), "");
assert.deepEqual(normalizeDomains("acme.com, @Acme.co.uk;acme.com"), ["acme.com", "acme.co.uk"]);
assert.deepEqual(normalizeDomains([" @EXAMPLE.org "]), ["example.org"]);
assert.deepEqual(normalizeDomains([]), []);
for (const bad of [["acme"], ["acme..com"], ["-acme.com"], ["acme.com/x"], ["a b.com"], [42]]) {
  assert.throws(() => normalizeDomains(bad), refused(400), JSON.stringify(bad));
}
assert.throws(() => normalizeDomains(Array.from({ length: 21 }, (_, i) => `d${i}.com`)), refused(400));
ok("domains are normalized, and anything that is not one is refused by name");
assert.ok(allowedEmail("anyone@anywhere.io", []));
assert.ok(allowedEmail("ANN@ACME.COM", ["acme.com"]));
assert.ok(!allowedEmail("ann@eu.acme.com", ["acme.com"]));
assert.ok(!allowedEmail("ann@acme.com.evil.io", ["acme.com"]));
assert.ok(!allowedEmail("", ["acme.com"]));
ok("an address matches its exact domain only, in any case; no list admits everyone");

// --- a deployment --------------------------------------------------------------

// Accounts as the auth instance lists them: newest first, in pages, with claims of their own.
function fakeAuth(people) {
  const users = people.map((p, i) => ({ uid: p.uid, identifier: p.email, claims: p.claims || {}, created: 1000 + i }));
  const writes = [];
  return {
    writes,
    users,
    auth: {
      async listUsers(_t, { limit = 100, cursor = "", q = "" } = {}) {
        const all = [...users].filter((u) => !q || u.identifier.includes(q)).sort((a, b) => b.created - a.created);
        const from = cursor ? Number(cursor) : 0;
        const page = all.slice(from, from + Math.min(limit, 3)); // small pages, so paging is exercised
        const more = from + page.length < all.length;
        return { users: page, has_more: more, ...(more ? { cursor: String(from + page.length) } : {}) };
      },
      async getUser(_t, uid) {
        return users.find((u) => u.uid === uid) || null;
      },
      async setClaims(_t, uid, claims) {
        writes.push([uid, claims]);
        users.find((u) => u.uid === uid).claims = claims;
        return { updated: true };
      },
    },
  };
}

const people = [
  { uid: "founder", email: "founder@acme.com" },
  { uid: "colleague", email: "colleague@ACME.com", claims: { boards: ["-", "shared"] } },
  { uid: "contractor", email: "contractor@gmail.com", claims: { boards: ["-", "shared"], role: "x" } },
  { uid: "visitor", email: "visitor@other.io", claims: { boards: ["-"] } },
  { uid: "late", email: "late@acme.com" },
];
const { store, table } = testStore();
const { auth, writes } = fakeAuth(people);
const human = (uid) => ({ kind: "human", uid, email: people.find((p) => p.uid === uid).email, name: uid, claims: {} });
const ctx = (caller, extra = {}) => ({ caller, store, env: { auth }, cfg: { authInstance: "dutyboard-auth" }, ...extra });
forgetPolicy();

console.log("the owner");
const read = await getSignInPolicy(ctx(human("late")));
assert.deepEqual(read, { allowed_domains: [], owner: false, owner_email: "founder@acme.com" });
assert.equal(table("settings").get("sign_in").owner_uid, "founder");
ok("is the first account, found by paging to the end of a newest-first list, and recorded");
assert.equal((await getSignInPolicy(ctx(human("founder")))).owner, true);
ok("and is told so");

console.log("changing the list");
await assert.rejects(() => setSignInPolicy(ctx(human("colleague")), { allowed_domains: ["acme.com"] }), refused(403));
await assert.rejects(
  () => setSignInPolicy(ctx({ kind: "agent", projectId: "b", tokenKey: "t" }), { allowed_domains: ["acme.com"] }),
  (e) => e.status >= 400
);
ok("is refused to anyone but the owner, and to agents");
await assert.rejects(() => setSignInPolicy(ctx(human("founder")), { allowed_domains: ["other.io"] }), refused(400));
await assert.rejects(() => setSignInPolicy(ctx(human("founder")), { allowed_domains: ["not a domain"] }), refused(400));
assert.deepEqual((await readPolicy(store, { fresh: true })).allowed_domains, []);
ok("a list that would shut the owner out, or a bad entry, is refused and changes nothing");

const saved = await setSignInPolicy(ctx(human("founder")), { allowed_domains: "Acme.com" });
assert.deepEqual(saved.allowed_domains, ["acme.com"]);
assert.equal(saved.outside, 2);
assert.deepEqual([...saved.outside_named].sort(), ["contractor@gmail.com", "visitor@other.io"]);
assert.equal(saved.complete, true);
ok("saves, and names the people it shuts out");
assert.deepEqual(writes, [["contractor", { boards: ["-"], role: "x" }]]);
assert.equal(saved.cleared, 1);
ok("takes back only the board reads an outsider's claim granted, keeping their other claims");

console.log("the gate");
await admitPerson(human("colleague"), store);
await admitPerson({ kind: "agent", projectId: "b" }, store);
await admitPerson({ kind: "machine", machineId: "m" }, store);
await assert.rejects(() => admitPerson(human("contractor"), store), refused(403, "DOMAIN_NOT_ALLOWED"));
await assert.rejects(
  () => admitPerson(human("visitor"), store),
  (e) => e.code === "DOMAIN_NOT_ALLOWED" && /acme\.com/.test(e.message) && /visitor@other\.io/.test(e.message)
);
ok("lets in the listed domain, in any case, and agents and machines; refuses others with words a person can act on");
forgetPolicy();
await assert.rejects(() => admitPerson(human("contractor"), store), refused(403));
ok("holds in an isolate that only reads the stored list");

console.log("adding a member");
await store.putOne("projects", "shared", { owner_uid: "founder", name: "Shared", created_at: 1 });
await assert.rejects(
  () => addMember(ctx(human("founder")), { project_id: "shared", email: "contractor@gmail.com" }),
  (e) => e.status === 400 && /cannot sign in to this DutyBoard/.test(e.message)
);
ok("refuses someone the deployment would not let in");

console.log("opening it again");
const reopened = await setSignInPolicy(ctx(human("founder")), { allowed_domains: [] });
assert.deepEqual(reopened, { allowed_domains: [], outside: 0, outside_named: [], cleared: 0, complete: true });
await admitPerson(human("contractor"), store);
ok("an empty list lets everyone in again, at once in the isolate that saved it");

console.log("a run that cannot afford the sweep");
let left = 43; // RUN_RESERVE is 40: room for three calls
const metered = ctx(human("founder"), { budget: { left: () => left--, used: () => 0 } });
const partial = await setSignInPolicy(metered, { allowed_domains: ["acme.com"] });
assert.equal(partial.complete, false);
ok("says it stopped short, so the owner saves again rather than believing everyone was reached");

console.log(`\n✔ ${passed} sign-in policy checks passed`);
