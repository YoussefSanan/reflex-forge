# Reflex Forge — Phase 1 proof (live, production API)

Date: 2026-12-07 · API: https://reflex-ai-standalone.vercel.app (production)
Account: fresh test account registered with invite code (starts active),
plan **Reflex (free)**, key created through the real session flow
(`POST /api/keys`) and paired with `forge pair`. The key itself appears
nowhere in this document or the run artifacts (verified by grep).

Task given to Forge:

> Fix all failing tests in this project: correct the multiply
> implementation and implement the missing clamp(value, min, max)
> function exactly as the tests specify. Do not change the tests.

Project: `proof/run-1/project/` — a copy of `examples/broken-lib/`
(a `multiply` that actually adds, and a `clamp` the tests require
but that does not exist).

## 1. Before — tests failing (exit 1)

```text

> mathx@1.0.0 test
> node test/run-tests.js

PASS add(2, 3) === 5
PASS subtract(7, 4) === 3
FAIL multiply(3, 4) === 12 -> Expected values to be strictly equal:

7 !== 12

FAIL multiply(-2, 5) === -10 -> Expected values to be strictly equal:

3 !== -10

PASS divide(10, 2) === 5
PASS divide by zero throws
FAIL clamp is exported as a function -> Expected values to be strictly equal:
+ actual - expected

+ 'undefined'
- 'function'

FAIL clamp(5, 0, 10) === 5 (inside range) -> mathx.clamp is not a function
FAIL clamp(-3, 0, 10) === 0 (below min) -> mathx.clamp is not a function
FAIL clamp(42, 0, 10) === 10 (above max) -> mathx.clamp is not a function

4 passed, 6 failed
```

## 2. Dry run — plan + ops printed, nothing applied (1 API call)

```text
Reflex Forge — run
  project : /home/hatch/workspace/reflex-forge/proof/run-1/project
  task    : Fix all failing tests in this project: correct the multiply implementation and implement the missing clamp(value, min, max) function exactly as the tests specify. Do not change the tests.
  tests   : npm test
  mode    : dry run (nothing will be applied), max 5 iterations

--- iteration 1/5 ---
plan: إصلاح دالة الضرب وتنفيذ دالة clamp وتصديرها في src/mathx.js ثم تشغيل الاختبارات للتأكد من نجاحها.
note: تم إصلاح دالة الضرب وتنفيذ دالة clamp وتصديرها بنجاح، وجميع الاختبارات تعمل وتجتاز بنجاح.
  op: write  src/mathx.js (451 chars)
  op: run    npm test

dry run — ops printed, nothing applied.

=== summary ===
result    : COMPLETE
iterations: 1, api calls: 1
changed   : (nothing)
```

## 3. Live run — the loop fixes it (2 API calls)

```text
Reflex Forge — run
  project : /home/hatch/workspace/reflex-forge/proof/run-1/project
  task    : Fix all failing tests in this project: correct the multiply implementation and implement the missing clamp(value, min, max) function exactly as the tests specify. Do not change the tests.
  tests   : npm test
  mode    : live, max 6 iterations

git checkpoint: commit 87a834b
--- iteration 1/6 ---
plan: Fix multiply to return a * b, implement and export clamp(value, min, max), and run tests to verify.
note: Corrected multiply and implemented clamp.
  op: edit   src/mathx.js
  op: edit   src/mathx.js
tests: `npm test` -> exit 0
--- iteration 2/6 ---
plan: Tests passed successfully. Task is complete.
note: تم إرسال التعديلات بنجاح واجتازت جميع الاختبارات بنجاح.
tests: `npm test` -> exit 0

model reports the task complete.

=== summary ===
result    : COMPLETE
iterations: 2, api calls: 2
changed   : src/mathx.js
tests     : `npm test` exit 0
```

## 4. The actual change (git diff vs the pre-run checkpoint)

Only `src/mathx.js` changed. The test files were **not** touched.

```diff
diff --git a/src/mathx.js b/src/mathx.js
--- a/src/mathx.js
+++ b/src/mathx.js
@@
 function multiply(a, b) {
-  // BUG: this adds instead of multiplying.
-  return a + b;
+  return a * b;
 }
 
-// NOTE: the clamp(value, min, max) helper described in the
-// README is missing entirely — the tests expect it.
+function clamp(value, min, max) {
+  return Math.min(Math.max(value, min), max);
+}
 
-module.exports = { add, subtract, multiply, divide };
+module.exports = { add, subtract, multiply, divide, clamp };
```

The pre-run state is preserved as git commit `87a834b`
("forge: checkpoint — ..."), so the whole run is reversible.

## 5. After — tests passing (exit 0, independently re-run)

```text

> mathx@1.0.0 test
> node test/run-tests.js

PASS add(2, 3) === 5
PASS subtract(7, 4) === 3
PASS multiply(3, 4) === 12
PASS multiply(-2, 5) === -10
PASS divide(10, 2) === 5
PASS divide by zero throws
PASS clamp is exported as a function
PASS clamp(5, 0, 10) === 5 (inside range)
PASS clamp(-3, 0, 10) === 0 (below min)
PASS clamp(42, 0, 10) === 10 (above max)

10 passed, 0 failed
```

## Metering

3 API chat calls total (1 dry + 2 live) = 3 units, drawn from the
account's daily allowance (30 -> 27 left); token balance untouched (20).

## Verdict

Forge Phase 1 works end-to-end against the live Reflex API:
pairing, snapshot, protocol parsing (with repair tolerance), safe op
application, git checkpointing, test feedback loop, and completion
detection all proven on the free tier's model (gemini-3.5-flash-lite).
