/** One name, written many ways (src/ground/names.ts). Made-up names. */
import { fullerName, personName, placeName, samePerson, samePlace } from '../src/ground';

let bad = 0;
const ok = (c: unknown, what: string) => {
  if (!c) {
    bad++;
    console.log(`FAIL ${what}`);
  }
};
ok(personName('QUILL, JANE') === 'Jane Quill', 'LAST, FIRST turned round and made readable');
ok(personName('Dr. MARCO VELL') === 'Marco Vell', 'title dropped, capitals made readable');
ok(personName('Jane McQuill, MD') === 'Jane McQuill', 'mixed case kept as written');
ok(samePerson('J QUILL', 'Dr. Jane Quill'), 'an initial agrees with the first name');
ok(samePerson('Quill', 'Jane Quill'), 'a last name alone agrees');
ok(!samePerson('Rina Hale', 'Tomas Hale'), 'two first names are two people');
ok(!samePerson('Jane Quill', 'Jane Quinn'), 'two last names are two people');
ok(placeName('NORTHWIND PHARMACY #12 (555) 555-0100') === 'Northwind Pharmacy #12', 'phone dropped from a place');
ok(samePlace('Brightlab', 'BRIGHTLAB EAST BRANCH'), 'a place and its branch');
ok(!samePlace('Brightlab', 'Brightwater Clinic'), 'a shared start of a word is not the same place');
ok(fullerName('M Vell', 'Marco Vell') === 'Marco Vell', 'the fuller name is kept');
console.log(bad ? `names: ${bad} failed` : 'names: all passed');
process.exit(bad ? 1 : 0);
