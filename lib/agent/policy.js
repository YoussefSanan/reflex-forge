'use strict';
/**
 * policy.js — approval tiers, path grants, kill switch.
 *
 * Tiers:
 *   read     auto-approved (list/read/search/screenshot/page text)
 *   write    needs explicit approval (file write, shell, open app,
 *            browser submit)
 *   critical ALWAYS needs approval, even in auto/--yes mode
 *            (delete, destructive shell, anything touching
 *            credentials or payment — and typing into password /
 *            card fields is refused outright, never approved)
 *
 * Paths: the project dir is the default sandbox (read+write).
 * Anywhere else needs a stored grant (agent.json) or a one-time
 * approval for that single action. Grants are user-managed via
 * `forge agent grant|revoke|grants`.
 *
 * Kill switch: REFLEX_AGENT_OFF=1, or the file
 * ~/.config/reflex-forge/agent.off (`forge agent off|on`).
 */
const fs = require('fs');
const os = require('os');
const path = require('path');

function agentConfigDir() {
  if (process.env.REFLEX_AGENT_HOME) return process.env.REFLEX_AGENT_HOME;
  const xdg = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config');
  return path.join(xdg, 'reflex-forge');
}
function grantsPath() { return path.join(agentConfigDir(), 'agent.json'); }
function killSwitchPath() { return path.join(agentConfigDir(), 'agent.off'); }

function isKilled() {
  if (process.env.REFLEX_AGENT_OFF === '1' || process.env.FORGE_AGENT_OFF === '1') return true;
  try { return fs.existsSync(killSwitchPath()); } catch (_) { return false; }
}
function setKillSwitch(on) {
  const p = killSwitchPath();
  if (on) {
    fs.mkdirSync(path.dirname(p), { recursive: true, mode: 0o700 });
    fs.writeFileSync(p, new Date().toISOString() + '\n', { mode: 0o600 });
  } else {
    try { fs.unlinkSync(p); } catch (_) { /* already on */ }
  }
  return p;
}

function loadGrants() {
  try {
    const cfg = JSON.parse(fs.readFileSync(grantsPath(), 'utf8'));
    return Array.isArray(cfg.grants) ? cfg.grants.filter((g) => g && g.path) : [];
  } catch (_) { return []; }
}
function saveGrants(grants) {
  const p = grantsPath();
  fs.mkdirSync(path.dirname(p), { recursive: true, mode: 0o700 });
  const tmp = p + '.tmp-' + process.pid;
  fs.writeFileSync(tmp, JSON.stringify({ grants }, null, 2) + '\n', { mode: 0o600 });
  fs.renameSync(tmp, p);
  return p;
}
function addGrant(dir, access) {
  const abs = path.resolve(String(dir).replace(/^~(?=$|\/)/, os.homedir()));
  const grants = loadGrants().filter((g) => path.resolve(g.path) !== abs);
  grants.push({ path: abs, access: access === 'read' ? 'read' : 'write', grantedAt: new Date().toISOString() });
  saveGrants(grants);
  return grants;
}
function removeGrant(dir) {
  const abs = path.resolve(String(dir).replace(/^~(?=$|\/)/, os.homedir()));
  const grants = loadGrants().filter((g) => path.resolve(g.path) !== abs);
  saveGrants(grants);
  return grants;
}

/** Real path of the nearest existing ancestor + the rest, so a
 * symlink inside the sandbox cannot smuggle writes outside it. */
function realResolve(p) {
  let cur = path.resolve(p);
  const rest = [];
  while (true) {
    try {
      const real = fs.realpathSync(cur);
      return rest.length ? path.join(real, ...rest.reverse()) : real;
    } catch (_) {
      const parent = path.dirname(cur);
      if (parent === cur) return path.resolve(p);
      rest.push(path.basename(cur));
      cur = parent;
    }
  }
}
function isInside(parent, child) {
  const rel = path.relative(parent, child);
  return rel === '' || (!rel.startsWith('..' + path.sep) && rel !== '..' && !path.isAbsolute(rel));
}

/**
 * Where does `target` stand? Returns
 * {abs, zone: 'sandbox'|'granted'|'outside', access: 'read'|'write'|null}
 */
function classifyPath(target, sandboxDir, grants) {
  const abs = realResolve(path.isAbsolute(target) ? target : path.join(sandboxDir, target));
  const sandbox = realResolve(sandboxDir);
  if (isInside(sandbox, abs)) return { abs, zone: 'sandbox', access: 'write' };
  for (const g of grants || loadGrants()) {
    if (isInside(realResolve(g.path), abs)) {
      return { abs, zone: 'granted', access: g.access === 'read' ? 'read' : 'write' };
    }
  }
  return { abs, zone: 'outside', access: null };
}

const READ_ONLY_SHELL = /^\s*(ls|pwd|whoami|date|echo|wc|which|uname|hostname|df|du|free|ps|git\s+(status|log|diff|branch)|node\s+(-v|--version)|npm\s+(--version|ls|list))\b[^|;&><`$]*$/;
const DESTRUCTIVE_SHELL = /\b(rm|rmdir|mv|dd|mkfs|shred|truncate|chmod|chown|kill|killall|pkill|format|del|erase|shutdown|reboot|Remove-Item|Clear-Content|rd\s+\/s|git\s+push|npm\s+publish|reg\s+delete|sc\s+delete|schtasks\s+\/delete)\b|>\s*\S|>>|\|\s*(sh|bash|powershell)\b|curl\b[^|]*(-X\s*(POST|PUT|DELETE|PATCH)|--data|-d\s)|Invoke-(WebRequest|RestMethod)\b[^|]*-Method\s+(Post|Put|Delete|Patch)/i;

function classifyShell(command) {
  if (READ_ONLY_SHELL.test(command)) return 'read';
  if (DESTRUCTIVE_SHELL.test(command)) return 'critical';
  return 'write';
}

/** Password / payment fields: typing is refused, full stop. */
function isSensitiveField(field) {
  if (!field) return false;
  const hay = [field.type, field.name, field.id, field.autocomplete, field.placeholder, field.label]
    .filter(Boolean).join(' ').toLowerCase();
  return field.type === 'password' ||
    /(password|passwd|current-password|new-password|one-time-code|otp|cc-number|cc-csc|cc-exp|card|cvv|cvc|pin)/.test(hay);
}

/** Desktop typing context: an active-window title / app name that
 * looks like sign-in, payment or verification. Typing there is
 * refused outright (desktop.js), same rule as password fields. */
const SENSITIVE_CONTEXT = /(password|passwd|sign[ -]?in|log[ -]?in|checkout|payment|pay now|credit card|debit card|card number|cvv|cvc|one[ -]?time code|verification code|otp|banking|wallet|كلمة المرور|تسجيل الدخول|دفع|بطاقة|تحقق)/i;
function isSensitiveContext(ctx) {
  if (!ctx) return false;
  const hay = [ctx.title, ctx.app, ctx.label].filter(Boolean).join(' ');
  return SENSITIVE_CONTEXT.test(hay);
}

const ACTION_TIERS = {
  'fs.list': 'read', 'fs.read': 'read', 'fs.stat': 'read',
  'inspect.file': 'read', 'inspect.dir': 'read', 'fs.search': 'read',
  'net.fetch': 'write', // outbound GET: approval once per task scope
  'fs.write': 'write', 'fs.mkdir': 'write', 'fs.copy': 'write',
  'fs.move': 'critical', 'fs.delete': 'critical',
  'open.url': 'write', 'open.app': 'write',
  'browser.navigate': 'read', 'browser.click': 'read', 'browser.clickAt': 'read',
  'browser.type': 'read', 'browser.submit': 'critical', 'browser.upload': 'write',
  'browser.text': 'read', 'browser.screenshot': 'read', 'browser.url': 'read', 'browser.waitSignIn': 'read',
  'screen.screenshot': 'read',
  // Desktop input (v2): EVERY mouse/keyboard/window/app action is
  // critical — approval every single time, --yes never covers it.
  // Only pure observation is read.
  'desktop.status': 'read', 'desktop.screen.info': 'read',
  'desktop.mouse.position': 'read', 'desktop.window.list': 'read',
  'desktop.mouse.move': 'critical', 'desktop.mouse.click': 'critical',
  'desktop.mouse.drag': 'critical', 'desktop.mouse.scroll': 'critical',
  'desktop.key.type': 'critical', 'desktop.key.press': 'critical',
  'desktop.window.focus': 'critical', 'desktop.window.move': 'critical',
  'desktop.window.resize': 'critical', 'desktop.window.close': 'critical',
  'desktop.app.launch': 'critical', 'desktop.app.focus': 'critical',
  // shell.run tier comes from classifyShell
};

/**
 * Consequential UI action (full-parity execution, 2026-12-12):
 * a click/submit whose visible label commits money, sends as the
 * user, books/orders, deletes, or confirms an irreversible step
 * is CRITICAL no matter which op carries it — the user approves
 * that exact step with its exact label. Routine navigation, search, compare and form-filling need NO
 * approval; only consequential commits do.
 */
const CONSEQUENTIAL_LABEL = /(pay\b|pay now|buy now|place (?:the )?order|confirm (?:order|purchase|booking|payment)|complete (?:purchase|payment|order)|checkout|subscribe|send\b|post\b|publish|delete|remove account|cancel (?:subscription|order|booking)|transfer|withdraw|ادفع|الدفع|اشتري|اشترِ|تأكيد (?:الطلب|الشراء|الحجز|الدفع)|إتمام (?:الشراء|الدفع|الطلب)|اطلب الآن|احجز الآن|أرسل|ارسال|إرسال|انشر|احذف|حذف|إلغاء الاشتراك|حوّل|تحويل)/i;
function isConsequential(action, args) {
  if (!args) return false;
  if (action === 'shell.run') return classifyShell(args.command || '') === 'critical';
  if (action !== 'browser.click' && action !== 'browser.clickAt' &&
      action !== 'browser.submit' && action !== 'desktop.mouse.click') return false;
  const label = [args.text, args.label, args.title].filter(Boolean).join(' ');
  if (CONSEQUENTIAL_LABEL.test(label)) return true;
  // Coordinate/selector clicks with NO visible label: unknown
  // target could be Pay/Send — critical, user approves exact step.
  if (!label && (action === 'browser.clickAt' || action === 'desktop.mouse.click')) return true;
  if (!label && args.selector && /pay|checkout|order|submit|send|publish|delete|confirm|buy/i.test(String(args.selector))) return true;
  return false;
}

/* Owner per-device permissions (universal connection): action
 * -> permission key. Off = refused outright, no approval can
 * override; sensitive tiers still ask when permission is on. */
const ACTION_PERMISSION = [
  [/^fs\.|^inspect\./, 'files'],
  [/^browser\.|^open\.url/, 'browser'],
  [/^open\.app|^desktop\./, 'apps'],
  [/^shell\./, 'shell'],
  [/screenshot/, 'screenshot'],
  [/^net\.fetch|^browser\.upload/, 'transfer'],
];
let devicePermissions = null;
function setDevicePermissions(p) { devicePermissions = p || null; }
function permissionAllows(action, permissions) {
  permissions = permissions || devicePermissions;
  if (!permissions) return true;
  for (const [re, key] of ACTION_PERMISSION) {
    if (re.test(action)) return permissions[key] !== false;
  }
  return true;
}

module.exports = {
  agentConfigDir, grantsPath, killSwitchPath, isKilled, setKillSwitch,
  loadGrants, addGrant, removeGrant, classifyPath, realResolve, isInside,
  classifyShell, isSensitiveField, isSensitiveContext, ACTION_TIERS,
  isConsequential, permissionAllows, ACTION_PERMISSION, setDevicePermissions,
};
