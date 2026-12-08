# Reflex Forge — وكيل البرمجة الذاتي من Reflex AI

**Reflex Forge** هو وكيل برمجة يعمل من سطر الأوامر (بنفس أسلوب Claude Code):
تصفه بالمهمة بلغة طبيعية — عربي أو إنجليزي — فيخطط وينفّذ بنفسه داخل مجلد
مشروعك في حلقة **تخطيط ← كتابة ← اختبار ← إصلاح** حتى تنجح اختبارات المشروع.

يعمل على **أي لغة برمجة**، ويرتبط بحساب Reflex الخاص بك من المتصفح
بكود واحد — وهو منتج مدفوع ضمن اشتراكات Reflex الشهرية.

---

## الاشتراك والتجربة

- **Reflex Prime (٤٩ ج/شهر)** و **Reflex Apex (١٤٩ ج/شهر)**: Forge مشمول
  في الاشتراك، وكل نداء للنموذج يُحاسَب من رصيد وحدات حسابك كأي نداء API.
- **Reflex (المجاني)**: تجربة مجانية — **٢٠ إجراء Forge شهرياً**؛ بعدها
  تحتاج الترقية من داخل Reflex.
- الدفع يتم عبر Reflex Pay داخل Reflex (لا توجد أي بوابة دفع خارجية).

تحقق من حالتك في أي وقت: `forge whoami`

---

## المتطلبات

- **Node.js إصدار 18 أو أحدث** (نسخة LTS من https://nodejs.org)
- حساب Reflex (التسجيل مجاني) — الربط يتم من المتصفح،
  والمفتاح (`rfx_...`) يصلك تلقائياً بعد الموافقة
- أدوات لغة مشروعك نفسها (مثلاً Python + pytest، أو Go، أو Rust) —
  Forge يستخدم أوامر مشروعك كما هي.

---

## التثبيت

```bash
cd reflex-forge
npm link        # يجعل أمر forge متاحاً (أو شغّل: node bin/forge.js)
```

## تسجيل الدخول (مرة واحدة) — من المتصفح، زي Claude Code

```bash
forge login     # يفتح المتصفح على صفحة Reflex Forge
forge whoami    # تأكد من خطتك ورصيدك وحصة Forge
```

اللي بيحصل: `forge login` بيطلع كوداً قصيراً (٨ خانات) ويفتح متصفحك
على صفحة الربط — سجّل دخولك بحساب Reflex ووافق على الكود، وForge
بيستلم مفتاحه تلقائياً ويكمل لوحده. تقدر توافق كمان من تطبيق
Reflex على الموبايل: «حسابي ← Reflex Forge ← ربط جهاز جديد».
الكود صالح ١٠ دقائق ويُستخدَم مرة واحدة.

البديل اليدوي: من Reflex ← «مفاتيح الـAPI» أنشئ مفتاحاً وانسخه، ثم
`forge pair` والصقه عند الطلب (الإدخال مخفي).

المفتاح يُحفَظ محلياً بصلاحيات 0600 ولا يُطبَع ولا يُسجَّل أبداً،
والقفل الحقيقي في السيرفر: Forge يتحقق من باقتك مع كل تشغيل.

---

## الوضع التفاعلي (مثل Claude Code)

شغّل `forge` من داخل أي مشروع:

```bash
cd my-project
forge
```

هتفتح جلسة تفاعلية: اكتب المهمة كنص عادي، وشاهد الشغل يتدفق مباشرة
(خطة ← عمليات ← نتائج اختبارات). أوامر الجلسة:

| الأمر | الوظيفة |
|---|---|
| `/help` | قائمة الأوامر |
| `/mode` | وضع الأذونات الحالي |
| `/mode ask\|auto\|read-only` | تغيير وضع الأذونات |
| `/model` | نسخة Reflex التي ترد عليك (تتبع خطتك) |
| `/clear` | نسيان المحادثة ومسح الشاشة |
| `/login` | تسجيل دخول من المتصفح (أو `/login <key>` للربط اليدوي) |
| `/exit` | خروج |

الجلسة متعددة الأدوار: المحادثة تستمر بين المهام داخل نفس المشروع.

## أوضاع الأذونات

- **ask** (الافتراضي في الجلسة): كل تعديل يعرض عليك **Diff** قبل التنفيذ
  وينتظر موافقتك.
- **auto**: التنفيذ الفوري (سلوك التشغيل البرمجي/غير التفاعلي).
- **read-only**: ممنوع أي تعديل؛ القراءة والاختبارات فقط.

وفي كل الأوضاع: قائمة الأوامر الخطرة (sudo، حذف جذري، تنزيل وتنفيذ...)
محظورة نهائياً، وكل المسارات محصورة داخل مجلد المشروع، وقبل أي تشغيل
يأخذ Forge **نقطة حفظ Git** يمكن الرجوع إليها.

## التشغيل المباشر (مهمة واحدة)

```bash
forge run "أصلح الاختبارات الفاشلة وأضف دالة clamp كما تحددها الاختبارات"
forge run "اكتب اختبارات لوحدة المصادقة" --mode ask
forge run "راجع الأداء" --mode read-only
forge run "خطط فقط" --dry
```

## ذاكرة المشروع REFLEX.md

```bash
forge init      # ينشئ REFLEX.md في مشروعك
```

اكتب فيه وصف المشروع واتفاقيات الكود وأمر الاختبار
(`Test-Command: ...`) — يقرأه Forge في بداية كل جلسة ويعمل به.
ولو لم يجد Forge أمر اختبار في مشروعك سيسألك مرة واحدة ويحفظه هنا.

## اللغات المدعومة (كشف تلقائي لأمر الاختبار)

| اللغة | العلامة | الأمر المكتشف |
|---|---|---|
| Node | package.json | `npm test` |
| Python | pyproject.toml / pytest.ini | `python3 -m pytest -q` |
| Go | go.mod | `go test ./...` |
| Rust | Cargo.toml | `cargo test` |
| PHP | composer.json / phpunit.xml | `composer test` / `vendor/bin/phpunit` |
| Java | pom.xml / build.gradle | `mvn -q test` / `./gradlew test` |
| Ruby | Gemfile | `bundle exec rspec` / `rake test` |

أي لغة أخرى: مرّر `--cmd "أمر الاختبار"` أو أجب مرة واحدة وسيُحفَظ.

## مشاريع تجريبية داخل الحزمة

- `demo-project/` — مشروع JavaScript مكسور عمداً (٤ ناجح / ٦ فاشل).
- `demo-project-python/` — مشروع Python مكسور عمداً (٢ ناجح / ٥ فاشل).

جرّب: انسخ أيّاً منهما، شغّل اختباراته لترى الفشل، ثم
`forge run "أصلح كل الاختبارات الفاشلة دون تغيير الاختبارات"` وشاهد الإصلاح.

---

## English summary

Reflex Forge is Reflex AI's Claude Code-style terminal coding agent:
an interactive REPL plus a one-shot `forge run`, an ask/auto/read-only
permission model with diff previews, REFLEX.md project memory, and
automatic test-command detection for Node, Python, Go, Rust, PHP,
Java, and Ruby (any other language via `--cmd`). Sign-in is a
browser device-code flow (`forge login` — approve the code while
signed in to Reflex on the web or in the Android app; manual
`forge pair` with an `rfx_...` key remains as fallback). Included
with the monthly Reflex Prime and Reflex Apex plans, with a
20-action monthly trial on the free Reflex plan. Zero
dependencies, Node ≥ 18.
