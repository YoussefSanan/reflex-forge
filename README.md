# Reflex Code — بيسلّمك الشغل جاهز

**صُنع في مصر** · وكيل البرمجة الذاتي من Reflex AI

**Reflex Code** هو وكيل برمجة يعمل من سطر الأوامر (بنفس أسلوب Claude Code):
تصفه بالمهمة بلغة طبيعية — عربي أو إنجليزي — فيخطط وينفّذ بنفسه داخل مجلد
مشروعك في حلقة **تخطيط ← كتابة ← اختبار ← إصلاح** حتى تنجح اختبارات المشروع.

يعمل على **أي لغة برمجة**، ويرتبط بحساب Reflex الخاص بك من المتصفح
بكود واحد — وهو منتج مدفوع ضمن اشتراكات Reflex الشهرية.


## جديد في v0.4.0

- **بحث وقراءة عند الطلب**: عمليات `search` و`read` لاستكشاف المشاريع
  الكبيرة قبل التعديل، بدل الاعتماد على لقطة أولية فقط.
- **خريطة مشروع**: شجرة ملفات + أحجام + الرموز المُصدَّرة (JS/Python)،
  واختيار محتوى اللقطة بناءً على صلته بالمهمة.
- **إنشاء ملفات جديدة** بعملية `create` مستقلة ترفض الكتابة فوق ملف موجود.
- **مراجعة ذاتية**: بعد أول نجاح للاختبارات، يعيد قراءة الـdiff بحثاً عن
  حالات حدّية أو تراجعات قبل إعلان الاكتمال.
- **أوامر جلسة جديدة**: `/diff` و`/undo` و`/test` و`/cost`، وسجلّ تشغيل
  محلي في `.reflex-forge/history.json`.
- **`/model` حقيقي من السيرفر**: يُرسَل `modelMode` مع كل نداء ويُفرَض
  بحدّ خطتك (لا صعود فوق الخطة أبداً).

---

## الاشتراك والتجربة

- **Reflex Prime (٤٩ ج/شهر)** و **Reflex Apex (١٤٩ ج/شهر)**: Reflex Code مشمول
  في الاشتراك، وكل نداء للنموذج يُحاسَب من رصيد وحدات حسابك كأي نداء API.
- **Reflex (المجاني)**: تجربة مجانية — **٢٠ إجراء Reflex Code شهرياً**؛ بعدها
  تحتاج الترقية من داخل Reflex.
- الدفع يتم عبر Reflex Pay داخل Reflex (لا توجد أي بوابة دفع خارجية).

تحقق من حالتك في أي وقت: `reflex whoami`

---

## المتطلبات

- **Node.js إصدار 18 أو أحدث** (نسخة LTS من https://nodejs.org)
- حساب Reflex (التسجيل مجاني) — الربط يتم من المتصفح،
  والمفتاح (`rfx_...`) يصلك تلقائياً بعد الموافقة
- أدوات لغة مشروعك نفسها (مثلاً Python + pytest، أو Go، أو Rust) —
  Reflex Code يستخدم أوامر مشروعك كما هي.

---

## التثبيت

```bash
npm install -g @youssefsanan/reflexcode
```

الأمر الأساسي هو `reflex`، ويظل `forge` متاحاً كاسم توافق قديم.

## تسجيل الدخول (مرة واحدة) — من المتصفح، زي Claude Code

```bash
reflex login     # يفتح المتصفح على صفحة Reflex Code
reflex whoami    # تأكد من خطتك ورصيدك وحصة Reflex Code
```

اللي بيحصل: `reflex login` بيطلع كوداً قصيراً (٨ خانات) ويفتح متصفحك
على صفحة الربط — سجّل دخولك بحساب Reflex ووافق على الكود، وReflex Code
بيستلم مفتاحه تلقائياً ويكمل لوحده. تقدر توافق كمان من تطبيق
Reflex على الموبايل: «حسابي ← Reflex Code ← ربط جهاز جديد».
الكود صالح ١٠ دقائق ويُستخدَم مرة واحدة.

البديل اليدوي: من Reflex ← «مفاتيح الـAPI» أنشئ مفتاحاً وانسخه، ثم
`reflex pair` والصقه عند الطلب (الإدخال مخفي).

المفتاح يُحفَظ محلياً بصلاحيات 0600 ولا يُطبَع ولا يُسجَّل أبداً،
والقفل الحقيقي في السيرفر: Reflex Code يتحقق من باقتك مع كل تشغيل.

---

## الوضع التفاعلي (مثل Claude Code)

شغّل `reflex` من داخل أي مشروع:

```bash
cd my-project
reflex
```

هتفتح جلسة تفاعلية: اكتب المهمة كنص عادي، وشاهد الشغل يتدفق مباشرة
(خطة ← عمليات ← نتائج اختبارات). أوامر الجلسة:

| الأمر | الوظيفة |
|---|---|
| `/help` | قائمة الأوامر |
| `/mode` | وضع الأذونات الحالي |
| `/mode ask\|auto\|read-only` | تغيير وضع الأذونات |
| `/model` | نسخة Reflex التي ترد عليك — اختيار فعلي مُرسل للسيرفر وبحدّ خطتك |
| `/clear` | نسيان المحادثة ومسح الشاشة |
| `/diff` | عرض فروق شجرة العمل |
| `/undo` | الرجوع لآخر نقطة حفظ قبل تشغيل |
| `/test` | تشغيل أمر الاختبار المكتشف الآن |
| `/cost` | نداءات/إجراءات الجلسة الحالية |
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
يأخذ Reflex Code **نقطة حفظ Git** يمكن الرجوع إليها.

## التشغيل المباشر (مهمة واحدة)

```bash
reflex run "أصلح الاختبارات الفاشلة وأضف دالة clamp كما تحددها الاختبارات"
reflex run "اكتب اختبارات لوحدة المصادقة" --mode ask
reflex run "راجع الأداء" --mode read-only
reflex run "خطط فقط" --dry
```

## ذاكرة المشروع REFLEX.md

```bash
reflex init      # ينشئ REFLEX.md في مشروعك
```

اكتب فيه وصف المشروع واتفاقيات الكود وأمر الاختبار
(`Test-Command: ...`) — يقرأه Reflex Code في بداية كل جلسة ويعمل به.
ولو لم يجد Reflex Code أمر اختبار في مشروعك سيسألك مرة واحدة ويحفظه هنا.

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

- `examples/broken-lib/` — مشروع JavaScript مكسور عمداً (٤ ناجح / ٦ فاشل).

جرّب: انسخه، شغّل اختباراته لترى الفشل، ثم
`reflex run "أصلح كل الاختبارات الفاشلة دون تغيير الاختبارات"` وشاهد الإصلاح.

---

## English summary

Reflex Code — بيسلّمك الشغل جاهز (made in Egypt) is Reflex AI's Claude Code-style terminal coding agent:
an interactive REPL plus a one-shot `reflex run`, an ask/auto/read-only
permission model with diff previews, REFLEX.md project memory, and
automatic test-command detection for Node, Python, Go, Rust, PHP,
Java, and Ruby (any other language via `--cmd`). Sign-in is a
browser device-code flow (`reflex login` — approve the code while
signed in to Reflex on the web or in the Android app; manual
`reflex pair` with an `rfx_...` key remains as fallback). Included
with the monthly Reflex Prime and Reflex Apex plans, with a
20-action monthly trial. v0.4.0 adds project maps, search/read exploration, a distinct create op, a self-review pass, /diff /undo /test /cost, per-project history, and server-enforced per-call modelMode on the free Reflex plan. Zero
dependencies, Node ≥ 18.
