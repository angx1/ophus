import {
  validateDNI,
  validateNIE,
  validateCIF,
  validateIBAN,
  anonymize,
  deanonymize,
} from "../src/obfuscator.js";

// ─── Tiny test harness ────────────────────────────────────────────────────────

const tbody = document.getElementById("results");
let passed = 0,
  failed = 0;

function assert(condition, label, detail = "") {
  const tr = document.createElement("tr");
  const status = condition ? "pass" : "fail";
  if (condition) passed++;
  else failed++;
  tr.innerHTML = `
    <td>${label}</td>
    <td class="${status}">${condition ? "✓ PASS" : "✗ FAIL"}</td>
    <td>${detail}</td>`;
  tbody.appendChild(tr);
}

function assertEq(actual, expected, label) {
  const ok = actual === expected;
  assert(
    ok,
    label,
    ok
      ? ""
      : `expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`,
  );
}

// ─── DNI ─────────────────────────────────────────────────────────────────────

assert(validateDNI("12345678Z"), "DNI — valid (12345678Z)");
assert(!validateDNI("12345678A"), "DNI — wrong letter");
assert(!validateDNI("1234567Z"), "DNI — too short");
assert(!validateDNI("1234567XZ"), "DNI — non-numeric digits");

// ─── NIE ─────────────────────────────────────────────────────────────────────

assert(validateNIE("X5246315S"), "NIE — valid X prefix");
assert(validateNIE("Y3316535H"), "NIE — valid Y prefix");
assert(validateNIE("Z4901876Y"), "NIE — valid Z prefix");
assert(!validateNIE("X5246315A"), "NIE — wrong letter");
assert(!validateNIE("A5246315K"), "NIE — invalid prefix");
assert(!validateNIE("X524631K"), "NIE — too short");

// ─── CIF ─────────────────────────────────────────────────────────────────────

assert(
  validateCIF("A2801586A"),
  "CIF — valid letter control (A2801586A, control=A→1)",
);
assert(
  validateCIF("B01234569"),
  "CIF — valid numeric control (B01234569, control=9)",
);
assert(!validateCIF("A28015865"), "CIF — invalid checksum");
assert(
  !validateCIF("128015865"),
  "CIF — wrong format (digit instead of letter prefix)",
);

// ─── IBAN ─────────────────────────────────────────────────────────────────────

assert(validateIBAN("ES9121000418450200051332"), "IBAN — valid without spaces");
assert(
  validateIBAN("ES91 2100 0418 4502 0005 1332"),
  "IBAN — valid with spaces",
);
assert(!validateIBAN("ES0021000418450200051332"), "IBAN — wrong check digits");
assert(
  !validateIBAN("DE89370400440532013000"),
  "IBAN — non-ES prefix not matched",
);

// ─── Anonymize round-trip ─────────────────────────────────────────────────────

{
  const input =
    "Mi DNI es 12345678Z, mi IBAN es ES9121000418450200051332, " +
    "mi email es foo@example.com y mi teléfono es +34 612345678.";

  const { redacted, map } = anonymize(input);

  assert(!redacted.includes("12345678Z"), "Round-trip — DNI not in redacted");
  assert(
    !redacted.includes("ES9121000418450200051332"),
    "Round-trip — IBAN not in redacted",
  );
  assert(
    !redacted.includes("foo@example.com"),
    "Round-trip — email not in redacted",
  );
  assert(!redacted.includes("612345678"), "Round-trip — phone not in redacted");

  const restored = deanonymize(redacted, map);
  assertEq(
    restored,
    input,
    "Round-trip — deanonymize restores original exactly",
  );
}

// ─── Idempotency ─────────────────────────────────────────────────────────────

{
  const input = "Llámame al 612345678 mañana.";
  const { redacted: r1, map: m1 } = anonymize(input);
  const { redacted: r2, map: m2 } = anonymize(r1, m1);
  assertEq(r1, r2, "Idempotency — second pass produces identical output");
  assertEq(
    Object.keys(m1).length,
    Object.keys(m2).length,
    "Idempotency — map size unchanged on second pass",
  );
}

// ─── Cross-message map merge ──────────────────────────────────────────────────

{
  const msg1 = "Soy 12345678Z y mi email es foo@example.com";
  const msg2 =
    "El email de María es bar@example.org y su DNI también es 12345678Z";

  const { redacted: r1, map: m1 } = anonymize(msg1);
  const { redacted: r2, map: m2 } = anonymize(msg2, m1);

  const restored1 = deanonymize(r1, m2);
  const restored2 = deanonymize(r2, m2);

  assertEq(
    restored1,
    msg1,
    "Cross-message — msg1 restores correctly with merged map",
  );
  assertEq(
    restored2,
    msg2,
    "Cross-message — msg2 restores correctly with merged map",
  );

  // The same DNI should map to the same token in both messages
  const dniToken1 = r1.match(/\[DNI_\d+\]/)?.[0];
  const dniToken2 = r2.match(/\[DNI_\d+\]/)?.[0];
  assertEq(
    dniToken1,
    dniToken2,
    "Cross-message — same DNI reuses existing token",
  );
}

// ─── Luhn ─────────────────────────────────────────────────────────────────────

{
  const validCard = "4532015112830366"; // valid Visa test number
  const invalidCard = "4532015112830367"; // last digit flipped

  const { redacted: r1 } = anonymize(`card: ${validCard}`);
  assert(!r1.includes(validCard), "Luhn — valid card is anonymized");

  const { redacted: r2 } = anonymize(`card: ${invalidCard}`);
  assert(
    r2.includes(invalidCard),
    "Luhn — invalid card (bad Luhn) is NOT anonymized",
  );
}

// ─── Summary ──────────────────────────────────────────────────────────────────

document.getElementById("summary").innerHTML =
  `<p><strong>${passed} passed</strong>, <strong style="color:red">${failed} failed</strong> ` +
  `out of ${passed + failed} tests.</p>`;
