const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');
const { URL } = require('node:url');
const { DatabaseSync } = require('node:sqlite');
const { xlsx } = require('./src/xlsx');

const ROOT = __dirname;
const PORT = Number(process.env.SERVICE_DESK_PORT || 8080);
const HOST = process.env.SERVICE_DESK_HOST || '127.0.0.1';
const DATA_DIR = path.resolve(process.env.SERVICE_DESK_DATA_DIR || path.join(ROOT, 'data'));
const BACKUP_DIR = path.resolve(process.env.SERVICE_DESK_BACKUP_DIR || path.join(ROOT, 'backups'));
const ATTACHMENTS_DIR = path.resolve(process.env.SERVICE_DESK_ATTACHMENTS_DIR || path.join(ROOT, 'attachments'));
const CLIENT_ATTACHMENT_ROOT = String(process.env.SERVICE_DESK_CLIENT_ATTACHMENT_ROOT || '\\\\DESKTOP-SERVER\\售服附件').trim().replace(/[\\/]+$/, '');
const DB_PATH = path.join(DATA_DIR, 'service-desk.sqlite');
const SESSION_TTL_MS = 8 * 60 * 60 * 1000;
const MAX_JSON_BODY_BYTES = 12 * 1024 * 1024;
const MAX_ATTACHMENT_BYTES = 200 * 1024 * 1024;
const BACKUP_RETENTION = 30;
const BACKUP_CHECK_MS = 60 * 1000;
const LINE_PUSH_ENDPOINT = 'https://api.line.me/v2/bot/message/push';
const LINE_WEBHOOK_MAX_BYTES = 1024 * 1024;
const CASE_STATUS_VALUES = new Set(['processing', 'closed']);
const LEGACY_CASE_STATUS_MAP = {
  new: 'processing', void: 'closed', waitingCustomer: 'processing', waiting: 'processing', pending: 'processing',
  returned_to_business: 'processing', returned_to_service: 'processing'
};

fs.mkdirSync(DATA_DIR, { recursive: true });
fs.mkdirSync(BACKUP_DIR, { recursive: true });
fs.mkdirSync(ATTACHMENTS_DIR, { recursive: true });

const db = new DatabaseSync(DB_PATH);
db.exec('PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');
db.exec(`
  CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS cases (
    id TEXT PRIMARY KEY,
    customer TEXT NOT NULL,
    machine TEXT NOT NULL,
    contact TEXT NOT NULL DEFAULT '',
    phone TEXT NOT NULL DEFAULT '',
    email TEXT NOT NULL DEFAULT '',
    shipping_factory TEXT NOT NULL DEFAULT '',
    address TEXT NOT NULL DEFAULT '',
    warranty TEXT NOT NULL DEFAULT '',
    order_number TEXT NOT NULL DEFAULT '',
    manufactured_date TEXT NOT NULL DEFAULT '',
    improvement_unit TEXT NOT NULL DEFAULT '',
    report_date TEXT NOT NULL DEFAULT '',
    service_date TEXT NOT NULL DEFAULT '',
    owner TEXT NOT NULL DEFAULT '',
    assigned_to TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'processing',
    pending_action TEXT NOT NULL DEFAULT '',
    description TEXT NOT NULL DEFAULT '',
    handling TEXT NOT NULL DEFAULT '',
    return_reason TEXT NOT NULL DEFAULT '',
    responsibility TEXT NOT NULL DEFAULT '[]',
    is_test INTEGER NOT NULL DEFAULT 0,
    updated TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS categories (
    name TEXT PRIMARY KEY,
    group_name TEXT NOT NULL DEFAULT '待確認',
    pending INTEGER NOT NULL DEFAULT 0
  );
  CREATE TABLE IF NOT EXISTS parts (
    sku TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    method TEXT NOT NULL DEFAULT '',
    note TEXT NOT NULL DEFAULT '',
    active INTEGER NOT NULL DEFAULT 1
  );
  CREATE TABLE IF NOT EXISTS customers (
    name TEXT PRIMARY KEY,
    contact TEXT NOT NULL DEFAULT '',
    phone TEXT NOT NULL DEFAULT '',
    email TEXT NOT NULL DEFAULT '',
    address TEXT NOT NULL DEFAULT ''
  );
  CREATE TABLE IF NOT EXISTS machines (
    name TEXT PRIMARY KEY,
    note TEXT NOT NULL DEFAULT ''
  );
  CREATE TABLE IF NOT EXISTS category_groups (
    name TEXT PRIMARY KEY,
    protected INTEGER NOT NULL DEFAULT 0
  );
  CREATE TABLE IF NOT EXISTS staff (
    name TEXT PRIMARY KEY,
    role TEXT NOT NULL DEFAULT 'service',
    active INTEGER NOT NULL DEFAULT 1,
    sort_order INTEGER NOT NULL DEFAULT 0
  );
  CREATE TABLE IF NOT EXISTS staff_accounts (
    staff_name TEXT PRIMARY KEY REFERENCES staff(name) ON DELETE CASCADE,
    password_hash TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS responsibility_departments (
    name TEXT PRIMARY KEY,
    active INTEGER NOT NULL DEFAULT 1
  );
  CREATE TABLE IF NOT EXISTS responsibility_reasons (
    department TEXT NOT NULL REFERENCES responsibility_departments(name) ON DELETE CASCADE,
    name TEXT NOT NULL,
    active INTEGER NOT NULL DEFAULT 1,
    PRIMARY KEY(department,name)
  );
  CREATE TABLE IF NOT EXISTS warranty_cards (
    number TEXT PRIMARY KEY,
    customer TEXT NOT NULL,
    machine TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS case_categories (
    case_id TEXT NOT NULL REFERENCES cases(id) ON DELETE CASCADE,
    category_name TEXT NOT NULL,
    PRIMARY KEY (case_id, category_name)
  );
  CREATE TABLE IF NOT EXISTS case_parts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    case_id TEXT NOT NULL REFERENCES cases(id) ON DELETE CASCADE,
    sku TEXT NOT NULL DEFAULT '',
    name TEXT NOT NULL DEFAULT '',
    method TEXT NOT NULL DEFAULT '',
    quantity INTEGER NOT NULL DEFAULT 1,
    state TEXT NOT NULL DEFAULT '待處理'
  );
  CREATE TABLE IF NOT EXISTS case_inquiries (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    case_id TEXT NOT NULL REFERENCES cases(id) ON DELETE CASCADE,
    asked_at TEXT NOT NULL,
    asker TEXT NOT NULL DEFAULT '',
    respondent TEXT NOT NULL DEFAULT '',
    question TEXT NOT NULL DEFAULT '',
    answer TEXT NOT NULL DEFAULT '',
    created_by_role TEXT NOT NULL DEFAULT 'admin'
  );
  CREATE TABLE IF NOT EXISTS case_messages (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    case_id TEXT NOT NULL REFERENCES cases(id) ON DELETE CASCADE,
    created_at TEXT NOT NULL,
    author_name TEXT NOT NULL,
    author_role TEXT NOT NULL,
    content TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS case_attachments (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    case_id TEXT NOT NULL REFERENCES cases(id) ON DELETE CASCADE,
    message_id INTEGER,
    original_name TEXT NOT NULL,
    stored_name TEXT NOT NULL,
    relative_path TEXT NOT NULL,
    mime_type TEXT NOT NULL DEFAULT 'application/octet-stream',
    size INTEGER NOT NULL DEFAULT 0,
    uploaded_at TEXT NOT NULL,
    uploaded_by TEXT NOT NULL DEFAULT 'admin'
  );
  CREATE INDEX IF NOT EXISTS idx_cases_updated ON cases(updated);
  CREATE INDEX IF NOT EXISTS idx_case_categories_name ON case_categories(category_name);
  CREATE INDEX IF NOT EXISTS idx_case_parts_sku ON case_parts(sku);
  CREATE INDEX IF NOT EXISTS idx_case_inquiries_case_id ON case_inquiries(case_id);
  CREATE INDEX IF NOT EXISTS idx_case_messages_case_id ON case_messages(case_id);
  CREATE INDEX IF NOT EXISTS idx_case_attachments_case_id ON case_attachments(case_id);
`);

if (!db.prepare('PRAGMA table_info(cases)').all().some(column => column.name === 'is_test')) {
  db.exec('ALTER TABLE cases ADD COLUMN is_test INTEGER NOT NULL DEFAULT 0');
}
for (const [column, definition] of [['order_number', "TEXT NOT NULL DEFAULT ''"], ['manufactured_date', "TEXT NOT NULL DEFAULT ''"], ['improvement_unit', "TEXT NOT NULL DEFAULT ''"]]) {
  if (!db.prepare('PRAGMA table_info(cases)').all().some(item => item.name === column)) db.exec(`ALTER TABLE cases ADD COLUMN ${column} ${definition}`);
}
function addColumn(table, name, definition) {
  if (!db.prepare(`PRAGMA table_info(${table})`).all().some(column => column.name === name)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${definition}`);
}
addColumn('cases', 'email', "TEXT NOT NULL DEFAULT ''");
addColumn('cases', 'shipping_factory', "TEXT NOT NULL DEFAULT ''");
addColumn('cases', 'return_reason', "TEXT NOT NULL DEFAULT ''");
addColumn('cases', 'responsibility', "TEXT NOT NULL DEFAULT '[]'");
addColumn('case_attachments', 'message_id', 'INTEGER');
db.exec('CREATE INDEX IF NOT EXISTS idx_case_attachments_message_id ON case_attachments(message_id)');
const currentHandlerWasMissing = !db.prepare('PRAGMA table_info(cases)').all().some(column => column.name === 'current_handler');
addColumn('cases', 'current_handler', "TEXT NOT NULL DEFAULT 'sales'");
addColumn('cases', 'pending_action', "TEXT NOT NULL DEFAULT ''");
addColumn('cases', 'assigned_to', "TEXT NOT NULL DEFAULT ''");
addColumn('customers', 'email', "TEXT NOT NULL DEFAULT ''");
const staffRolesWereMissing = !db.prepare('PRAGMA table_info(staff)').all().some(column => column.name === 'role');
addColumn('staff', 'role', "TEXT NOT NULL DEFAULT 'service'");
addColumn('staff', 'sales_scope', "TEXT NOT NULL DEFAULT 'domestic'");
const staffOrderWasMissing = !db.prepare('PRAGMA table_info(staff)').all().some(column => column.name === 'sort_order');
addColumn('staff', 'sort_order', 'INTEGER NOT NULL DEFAULT 0');
addColumn('case_inquiries', 'created_by_role', "TEXT NOT NULL DEFAULT 'admin'");

if (currentHandlerWasMissing) {
  db.exec("UPDATE cases SET current_handler = CASE WHEN status IN ('new','pending','returned_to_business','closed','void') THEN 'sales' ELSE 'service' END");
}
db.exec("UPDATE cases SET status = CASE status WHEN 'waitingCustomer' THEN 'processing' WHEN 'waiting' THEN 'processing' WHEN 'pending' THEN 'processing' WHEN 'returned_to_business' THEN 'processing' WHEN 'returned_to_service' THEN 'processing' ELSE status END WHERE status IN ('waitingCustomer','waiting','pending','returned_to_business','returned_to_service')");
db.exec("UPDATE cases SET pending_action = CASE WHEN status IN ('closed','void') THEN 'none' WHEN current_handler = 'service' THEN 'service' ELSE 'sales' END WHERE TRIM(pending_action) = ''");
db.exec("UPDATE cases SET assigned_to = owner WHERE TRIM(assigned_to) = ''");

db.prepare('INSERT OR IGNORE INTO category_groups(name, protected) VALUES(?, 1)').run('待確認');
for (const row of db.prepare('SELECT DISTINCT group_name AS name FROM categories WHERE TRIM(group_name) <> \'\'').all()) {
  db.prepare('INSERT OR IGNORE INTO category_groups(name, protected) VALUES(?, 0)').run(row.name);
}
for (const row of db.prepare('SELECT DISTINCT owner AS name FROM cases WHERE TRIM(owner) <> \'\'').all()) {
  const nextOrder = db.prepare('SELECT COALESCE(MAX(sort_order), 0) + 1 AS value FROM staff').get().value;
  db.prepare('INSERT OR IGNORE INTO staff(name, active, sort_order) VALUES(?, 1, ?)').run(row.name, nextOrder);
}
if (staffRolesWereMissing) db.exec("UPDATE staff SET role='sales' WHERE name IN (SELECT DISTINCT owner FROM cases WHERE TRIM(owner) <> '')");
if (staffOrderWasMissing) {
  const setStaffOrder = db.prepare('UPDATE staff SET sort_order=? WHERE name=?');
  let position = 1;
  for (const row of db.prepare('SELECT name FROM staff ORDER BY active DESC,name').all()) setStaffOrder.run(position++, row.name);
}
for (const row of db.prepare('SELECT warranty AS number,customer,machine FROM cases WHERE TRIM(warranty) <> \'\' ORDER BY updated,id').all()) {
  db.prepare('INSERT OR IGNORE INTO warranty_cards(number,customer,machine) VALUES(?,?,?)').run(row.number,row.customer,row.machine);
}
for (const row of db.prepare('SELECT customer AS name,contact,phone,email,address FROM cases WHERE TRIM(customer) <> \'\' ORDER BY updated DESC,id DESC').all()) {
  if (!db.prepare('SELECT 1 FROM customers WHERE name = ? COLLATE NOCASE').get(row.name)) db.prepare('INSERT INTO customers(name,contact,phone,email,address) VALUES(?,?,?,?,?)').run(row.name,row.contact,row.phone,row.email,row.address);
}
for (const row of db.prepare('SELECT machine AS name FROM cases WHERE TRIM(machine) <> \'\' ORDER BY updated DESC,id DESC').all()) {
  if (!db.prepare('SELECT 1 FROM machines WHERE name = ? COLLATE NOCASE').get(row.name)) db.prepare('INSERT INTO machines(name,note) VALUES(?,\'\')').run(row.name);
}

function nowIso() { return new Date().toISOString(); }
function json(value) { return JSON.stringify(value); }
function clone(value) { return JSON.parse(JSON.stringify(value)); }
function jsonArray(value) { try { const result = JSON.parse(value); return Array.isArray(result) ? result : []; } catch { return []; } }
function normalizeCaseStatus(value) { const status = String(value || 'processing'); return CASE_STATUS_VALUES.has(status) ? status : LEGACY_CASE_STATUS_MAP[status] || 'processing'; }
function defaultCurrentHandler() { return 'service'; }
function normalizeCurrentHandler(value, status) { return value === 'sales' || value === 'service' ? value : defaultCurrentHandler(status); }
function normalizePendingAction(value, status, currentHandler) {
  const normalizedStatus = normalizeCaseStatus(status);
  if (normalizedStatus === 'closed') return 'none';
  return value === 'sales' || value === 'service' ? value : normalizeCurrentHandler(currentHandler, normalizedStatus);
}
function setting(key) { return db.prepare('SELECT value FROM settings WHERE key = ?').get(key)?.value || null; }
function setSetting(key, value) { db.prepare('INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(key, value); }
function adminDisplayName() { return String(setting('admin_display_name') || '管理者').trim() || '管理者'; }
function hashPassword(password, salt = crypto.randomBytes(16).toString('hex')) {
  return `${salt}:${crypto.scryptSync(password, salt, 64).toString('hex')}`;
}
function verifyPassword(password, encoded) {
  if (!encoded || !encoded.includes(':')) return false;
  const [salt, expected] = encoded.split(':');
  const actual = crypto.scryptSync(password, salt, 64).toString('hex');
  return expected.length === actual.length && crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(actual));
}
function isEightDigitPassword(password) { return /^\d{8}$/.test(String(password || '')); }
function ensureAdminPassword() {
  if (setting('admin_password_hash')) return;
  const password = process.env.SERVICE_DESK_ADMIN_PASSWORD;
  if (!password) {
    throw new Error('尚未設定管理者密碼。首次啟動前請設定環境變數 SERVICE_DESK_ADMIN_PASSWORD；密碼不會寫入程式碼或資料庫明文。');
  }
  if (password.length < 8) throw new Error('SERVICE_DESK_ADMIN_PASSWORD 至少需要 8 個字元。');
  setSetting('admin_password_hash', hashPassword(password));
}
ensureAdminPassword();
for (const role of ['sales', 'service']) {
  const envName = `SERVICE_DESK_${role.toUpperCase()}_PASSWORD`;
  if (!setting(`${role}_password_hash`) && process.env[envName]) {
    if (process.env[envName].length < 8) throw new Error(`${envName} 至少需要 8 個字元。`);
    setSetting(`${role}_password_hash`, hashPassword(process.env[envName]));
  }
}

function readState() {
  const cases = db.prepare('SELECT * FROM cases ORDER BY updated DESC').all().map(row => ({
    id: row.id, customer: row.customer, machine: row.machine, contact: row.contact, phone: row.phone, email: row.email, shippingFactory: row.shipping_factory,
    address: row.address, warranty: row.warranty, orderNumber: row.order_number, manufacturedDate: row.manufactured_date,
    improvementUnit: row.improvement_unit, reportDate: row.report_date, serviceDate: row.service_date,
    owner: row.owner, assignedTo: row.assigned_to || row.owner, status: normalizeCaseStatus(row.status), currentHandler: normalizeCurrentHandler(row.current_handler, row.status), pendingAction: normalizePendingAction(row.pending_action, row.status, row.current_handler), description: row.description, handling: row.handling, returnReason: row.return_reason,
    responsibility: jsonArray(row.responsibility), isTest: Boolean(row.is_test), updated: row.updated,
    categories: db.prepare('SELECT category_name FROM case_categories WHERE case_id = ? ORDER BY category_name').all(row.id).map(item => item.category_name),
    parts: db.prepare('SELECT sku,name,method,quantity,state FROM case_parts WHERE case_id = ? ORDER BY id').all(row.id),
    inquiries: db.prepare('SELECT id,asked_at AS askedAt,asker,respondent,question,answer,created_by_role AS createdByRole FROM case_inquiries WHERE case_id = ? ORDER BY asked_at,id').all(row.id),
    messages: db.prepare('SELECT id,created_at AS createdAt,author_name AS authorName,author_role AS authorRole,content FROM case_messages WHERE case_id = ? ORDER BY created_at,id').all(row.id).map(message => ({ ...message, attachments: listMessageAttachments(message.id) }))
  }));
  return {
    cases,
    categories: db.prepare('SELECT name,group_name AS "group",pending FROM categories ORDER BY name').all().map(row => ({ ...row, pending: Boolean(row.pending) })),
    groups: db.prepare('SELECT name,protected FROM category_groups ORDER BY protected DESC,name').all().map(row => ({ ...row, protected: Boolean(row.protected) })),
    parts: db.prepare('SELECT sku,name,method,note,active FROM parts ORDER BY sku').all().map(row => ({ ...row, active: Boolean(row.active) })),
    customers: db.prepare('SELECT name,contact,phone,email,address FROM customers ORDER BY name').all(),
    machines: db.prepare('SELECT name,note FROM machines ORDER BY name').all(),
    staff: db.prepare('SELECT staff.name,staff.role,staff.sales_scope AS salesScope,staff.active,staff.sort_order AS sortOrder,EXISTS(SELECT 1 FROM staff_accounts WHERE staff_name=staff.name) AS login_enabled FROM staff ORDER BY staff.sort_order,name').all().map(row => ({ name:row.name, role:row.role, salesScope:row.salesScope === 'foreign' ? 'foreign' : 'domestic', active:Boolean(row.active), sortOrder:row.sortOrder, loginEnabled:Boolean(row.login_enabled) })),
    warrantyCards: db.prepare('SELECT number,customer,machine FROM warranty_cards ORDER BY customer,number').all(),
    responsibilityDepartments: db.prepare('SELECT name,active FROM responsibility_departments ORDER BY name').all().map(row => ({ ...row, active: Boolean(row.active) })),
    responsibilityReasons: db.prepare('SELECT department,name,active FROM responsibility_reasons ORDER BY department,name').all().map(row => ({ ...row, active: Boolean(row.active) }))
  };
}

function redactKnowledgeText(value) {
  return String(value || '')
    .replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi,'[已移除 Email]')
    .replace(/(?:\+?\d[\d\s()-]{6,}\d)/g,'[已移除電話]')
    .trim();
}
function aiKnowledgeMarkdown() {
  const closedCases = readState().cases.filter(item => item.status === 'closed');
  const lines = [
    '# 售服 AI 知識庫',
    '',
    `匯出時間：${nowIso()}`,
    `已結案技術案例：${closedCases.length} 筆`,
    '',
    '> 本文件僅供建立售服問答知識庫使用，已排除客戶、聯絡方式、地址、人員、留言、附件與原案號。故障描述及處理情況為自由輸入文字，上傳外部 AI 前請再次確認其中未含敏感資訊。',
    ''
  ];
  closedCases.forEach((item,index) => {
    const parts = (item.parts || []).map(part => [part.name,part.sku ? `（${part.sku}）` : '',part.method].filter(Boolean).join(' ')).filter(Boolean).join('；') || '未記錄';
    const responsibility = (item.responsibility || []).map(entry => `${entry.department}${entry.reasons?.length ? `：${entry.reasons.join('、')}` : ''}`).filter(Boolean).join('；') || '未記錄';
    lines.push(`## 技術案例 ${index + 1}`,'',`- 機型：${item.machine || '未記錄'}`,`- 出貨工廠：${item.shippingFactory || '未記錄'}`,`- 問題類別：${(item.categories || []).join('、') || '未分類'}`,`- 使用零件／處理方式：${parts}`,`- 責任歸屬：${responsibility}`,'',`### 故障描述`,'',redactKnowledgeText(item.description) || '未記錄','',`### 處理結果`,'',redactKnowledgeText(item.handling) || '未記錄','');
  });
  return lines.join('\n');
}

function responsibilityAnalysis(query = {}) {
  const keyword = String(query.keyword || '').trim().toLocaleLowerCase();
  const departmentFilter = String(query.department || '').trim();
  const detailDepartment = String(query.detailDepartment || '').trim();
  const pageSize = Math.min(100, Math.max(1, Number.parseInt(query.pageSize, 10) || 25));
  const page = Math.max(1, Number.parseInt(query.page, 10) || 1);
  const records = [];
  const rows = db.prepare("SELECT id,customer,machine,order_number,description,handling,owner,responsibility,updated FROM cases WHERE status='closed'").all();
  for (const row of rows) {
    const byDepartment = new Map();
    for (const entry of jsonArray(row.responsibility)) {
      const department = String(entry.department || '').trim();
      if (!department) continue;
      if (!byDepartment.has(department)) byDepartment.set(department, new Set());
      for (const reason of Array.isArray(entry.reasons) ? entry.reasons : []) {
        const value = String(reason || '').trim();
        if (value) byDepartment.get(department).add(value);
      }
    }
    for (const [department, reasons] of byDepartment) {
      const record = { id:row.id, customer:row.customer, machine:row.machine, orderNumber:row.order_number, description:row.description, handling:row.handling, owner:row.owner, updated:row.updated, department, reasons:[...reasons] };
      const searchText = [record.id,record.orderNumber,record.customer,record.machine,record.description,record.handling,record.owner,record.department,...record.reasons].join(' ').toLocaleLowerCase();
      if ((!keyword || searchText.includes(keyword)) && (!departmentFilter || record.department === departmentFilter)) records.push(record);
    }
  }
  const groups = new Map();
  for (const record of records) {
    if (!groups.has(record.department)) groups.set(record.department, new Map());
    groups.get(record.department).set(record.id, record);
  }
  const departments = [...groups].map(([name, cases]) => {
    const reasonCases = new Map();
    for (const record of cases.values()) {
      const reasons = record.reasons.length ? record.reasons : ['未填細項'];
      for (const reason of reasons) {
        if (!reasonCases.has(reason)) reasonCases.set(reason,new Set());
        reasonCases.get(reason).add(record.id);
      }
    }
    const reasons = [...reasonCases].map(([reason, ids]) => ({ name:reason, count:ids.size })).sort((a,b) => b.count - a.count || a.name.localeCompare(b.name,'zh-Hant'));
    return { name, count:cases.size, reasons };
  }).sort((a,b) => b.count - a.count || a.name.localeCompare(b.name,'zh-Hant'));
  const caseCount = new Set(records.map(record => record.id)).size;
  let detail = null;
  if (detailDepartment) {
    const items = [...(groups.get(detailDepartment)?.values() || [])].sort((a,b) => new Date(b.updated) - new Date(a.updated));
    const total = items.length;
    const totalPages = Math.max(1, Math.ceil(total / pageSize));
    const currentPage = Math.min(page, totalPages);
    detail = { department:detailDepartment, items:items.slice((currentPage - 1) * pageSize, currentPage * pageSize), page:currentPage, pageSize, total, totalPages };
  }
  return { departments, caseCount, detail };
}
function stateRevision() { return crypto.createHash('sha256').update(json(readState())).digest('hex'); }

function normalizeState(input) {
  if (!input || typeof input !== 'object') throw new Error('資料格式無效。');
  const keys = ['cases', 'categories', 'parts', 'customers', 'machines'];
  if (!keys.every(key => Array.isArray(input[key]))) throw new Error('備份資料缺少必要欄位。');
  const cases = input.cases.map(item => ({
      id: String(item.id || '').trim(), customer: String(item.customer || '').trim(), machine: String(item.machine || '').trim(),
      contact: String(item.contact || ''), phone: String(item.phone || ''), email: String(item.email || ''), shippingFactory: String(item.shippingFactory || '').trim(), address: String(item.address || ''), warranty: String(item.warranty || '').trim(),
      orderNumber: String(item.orderNumber || '').trim(), manufacturedDate: String(item.manufacturedDate || ''), improvementUnit: String(item.improvementUnit || '').trim(),
      reportDate: String(item.reportDate || ''), serviceDate: String(item.serviceDate || ''), owner: String(item.owner || ''), assignedTo: String(item.assignedTo || item.owner || ''), status: normalizeCaseStatus(item.status), currentHandler: normalizeCurrentHandler(item.currentHandler, item.status), pendingAction: normalizePendingAction(item.pendingAction, item.status, item.currentHandler),
      description: String(item.description || ''), handling: String(item.handling || ''), returnReason: String(item.returnReason || ''), responsibility: Array.isArray(item.responsibility) ? item.responsibility.map(entry => ({ department: String(entry.department || '').trim(), reasons: Array.isArray(entry.reasons) ? entry.reasons.map(String).filter(Boolean) : [] })).filter(entry => entry.department) : [], isTest: Boolean(item.isTest), updated: String(item.updated || nowIso()),
      categories: Array.isArray(item.categories) ? item.categories.map(String).filter(Boolean) : [],
      parts: Array.isArray(item.parts) ? item.parts.map(part => ({ sku: String(part.sku || ''), name: String(part.name || ''), method: String(part.method || ''), quantity: Math.max(1, Number(part.quantity) || 1), state: String(part.state || '待處理') })).filter(part => part.sku || part.name) : [],
      inquiries: Array.isArray(item.inquiries) ? item.inquiries.map(inquiry => ({ id: Number(inquiry.id) || null, askedAt: String(inquiry.askedAt || nowIso()), asker: String(inquiry.asker || ''), respondent: String(inquiry.respondent || ''), question: String(inquiry.question || ''), answer: String(inquiry.answer || ''), createdByRole: ['admin','sales','service'].includes(inquiry.createdByRole) ? inquiry.createdByRole : 'admin' })).filter(inquiry => inquiry.asker || inquiry.respondent || inquiry.question || inquiry.answer) : [],
      messages: Array.isArray(item.messages) ? item.messages.map(message => ({ id: Number(message.id) || null, createdAt: String(message.createdAt || nowIso()), authorName: String(message.authorName || '').trim(), authorRole: ['admin','sales','service'].includes(message.authorRole) ? message.authorRole : 'admin', content: String(message.content || '').trim() })).filter(message => message.authorName && message.content) : []
    })).map(item => { if (!item.id || !item.customer || !item.machine || !item.description) throw new Error('每筆案件都需要案號、客戶、機型與故障描述。'); return item; });
  const categories = input.categories.map(item => ({ name: String(item.name || '').trim(), group: String(item.group || '待確認').trim() || '待確認', pending: Boolean(item.pending) })).filter(item => item.name);
  const groupNames = new Set(['待確認', ...categories.map(item => item.group)]);
  const groups = (Array.isArray(input.groups) ? input.groups : []).map(item => ({ name: String(item.name || '').trim(), protected: Boolean(item.protected) })).filter(item => item.name);
  for (const name of groupNames) if (!groups.some(item => item.name === name)) groups.push({ name, protected: name === '待確認' });
  if (!groups.some(item => item.name === '待確認')) groups.push({ name: '待確認', protected: true });
  const owners = new Set(cases.flatMap(item => [item.owner,item.assignedTo]).filter(Boolean));
  const staff = (Array.isArray(input.staff) ? input.staff : []).map((item, index) => ({ name: String(item.name || '').trim(), role: ['admin','sales','service'].includes(item.role) ? item.role : (!item.role && owners.has(item.name) ? 'sales' : 'service'), salesScope: item.salesScope === 'foreign' ? 'foreign' : 'domestic', active: item.active !== false, sortOrder:index + 1 })).filter(item => item.name);
  for (const owner of owners) if (!staff.some(item => item.name === owner)) staff.push({ name: owner, role: 'sales', salesScope: 'domestic', active: true, sortOrder:staff.length + 1 });
  const warrantyCards = (Array.isArray(input.warrantyCards) ? input.warrantyCards : []).map(item => ({ number: String(item.number || '').trim(), customer: String(item.customer || '').trim(), machine: String(item.machine || '').trim() })).filter(item => item.number && item.customer && item.machine);
  const warrantyByNumber = new Map();
  for (const card of [...warrantyCards, ...cases.filter(item => item.warranty).map(item => ({ number: item.warranty.trim(), customer: item.customer, machine: item.machine }))]) {
    const key = card.number.toLocaleLowerCase();
    const existing = warrantyByNumber.get(key);
    if (existing && (existing.customer !== card.customer || existing.machine !== card.machine)) throw new Error(`保修卡「${card.number}」已綁定其他客戶或機台，請先核對資料。`);
    if (!existing) warrantyByNumber.set(key, card);
  }
  return {
    cases,
    categories,
    groups,
    parts: input.parts.map(item => ({ sku: String(item.sku || '').trim(), name: String(item.name || '').trim(), method: String(item.method || ''), note: String(item.note || ''), active: item.active !== false })).filter(item => item.sku && item.name),
    customers: input.customers.map(item => ({ name: String(item.name || '').trim(), contact: String(item.contact || ''), phone: String(item.phone || ''), email: String(item.email || ''), address: String(item.address || '') })).filter(item => item.name),
    machines: input.machines.map(item => ({ name: String(item.name || '').trim(), note: String(item.note || '') })).filter(item => item.name),
    staff,
    warrantyCards: [...warrantyByNumber.values()],
    responsibilityDepartments: (Array.isArray(input.responsibilityDepartments) ? input.responsibilityDepartments : []).map(entry => ({ name: String(entry.name || '').trim(), active: entry.active !== false })).filter(entry => entry.name),
    responsibilityReasons: (Array.isArray(input.responsibilityReasons) ? input.responsibilityReasons : []).map(entry => ({ department: String(entry.department || '').trim(), name: String(entry.name || '').trim(), active: entry.active !== false })).filter(entry => entry.department && entry.name)
  };
}

function replaceState(input) {
  const state = normalizeState(input);
  const existingAttachments = db.prepare('SELECT id,case_id,message_id,original_name,stored_name,relative_path,mime_type,size,uploaded_at,uploaded_by FROM case_attachments').all();
  const existingStaffAccounts = db.prepare('SELECT staff_name,password_hash,updated_at FROM staff_accounts').all();
  const tx = db.prepare('BEGIN');
  tx.run();
  try {
    db.exec('DELETE FROM case_attachments; DELETE FROM case_categories; DELETE FROM case_parts; DELETE FROM case_inquiries; DELETE FROM case_messages; DELETE FROM cases; DELETE FROM categories; DELETE FROM category_groups; DELETE FROM parts; DELETE FROM customers; DELETE FROM machines; DELETE FROM staff_accounts; DELETE FROM staff; DELETE FROM warranty_cards; DELETE FROM responsibility_reasons; DELETE FROM responsibility_departments;');
    const insertCase = db.prepare('INSERT INTO cases(id,customer,machine,contact,phone,email,shipping_factory,address,warranty,order_number,manufactured_date,improvement_unit,report_date,service_date,owner,assigned_to,status,current_handler,pending_action,description,handling,return_reason,responsibility,is_test,updated) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)');
    const insertCategoryLink = db.prepare('INSERT INTO case_categories(case_id,category_name) VALUES(?,?)');
    const insertPartLink = db.prepare('INSERT INTO case_parts(case_id,sku,name,method,quantity,state) VALUES(?,?,?,?,?,?)');
    const insertInquiry = db.prepare('INSERT INTO case_inquiries(id,case_id,asked_at,asker,respondent,question,answer,created_by_role) VALUES(?,?,?,?,?,?,?,?)');
    const insertMessage = db.prepare('INSERT INTO case_messages(id,case_id,created_at,author_name,author_role,content) VALUES(?,?,?,?,?,?)');
    for (const item of state.cases) {
      insertCase.run(item.id,item.customer,item.machine,item.contact,item.phone,item.email,item.shippingFactory,item.address,item.warranty,item.orderNumber,item.manufacturedDate,item.improvementUnit,item.reportDate,item.serviceDate,item.owner,item.assignedTo,item.status,item.currentHandler,item.pendingAction,item.description,item.handling,item.returnReason,json(item.responsibility),item.isTest ? 1 : 0,item.updated);
      for (const category of item.categories) insertCategoryLink.run(item.id, category);
      for (const part of item.parts) insertPartLink.run(item.id,part.sku,part.name,part.method,part.quantity,part.state);
      for (const inquiry of item.inquiries) insertInquiry.run(inquiry.id,item.id,inquiry.askedAt,inquiry.asker,inquiry.respondent,inquiry.question,inquiry.answer,inquiry.createdByRole);
      for (const message of item.messages) insertMessage.run(message.id,item.id,message.createdAt,message.authorName,message.authorRole,message.content);
    }
    const caseIds = new Set(state.cases.map(item => item.id));
    const messageIds = new Set(state.cases.flatMap(item => item.messages.map(message => message.id)).filter(Boolean));
    const insertAttachment = db.prepare('INSERT INTO case_attachments(id,case_id,message_id,original_name,stored_name,relative_path,mime_type,size,uploaded_at,uploaded_by) VALUES(?,?,?,?,?,?,?,?,?,?)');
    for (const attachment of existingAttachments) if (caseIds.has(attachment.case_id)) insertAttachment.run(attachment.id,attachment.case_id,messageIds.has(attachment.message_id) ? attachment.message_id : null,attachment.original_name,attachment.stored_name,attachment.relative_path,attachment.mime_type,attachment.size,attachment.uploaded_at,attachment.uploaded_by);
    const insertGroup = db.prepare('INSERT INTO category_groups(name,protected) VALUES(?,?)');
    for (const item of state.groups) insertGroup.run(item.name,item.protected ? 1 : 0);
    const insertCategory = db.prepare('INSERT INTO categories(name,group_name,pending) VALUES(?,?,?)');
    for (const item of state.categories) insertCategory.run(item.name,item.group,item.pending ? 1 : 0);
    const insertPart = db.prepare('INSERT INTO parts(sku,name,method,note,active) VALUES(?,?,?,?,?)');
    for (const item of state.parts) insertPart.run(item.sku,item.name,item.method,item.note,item.active ? 1 : 0);
    const insertCustomer = db.prepare('INSERT INTO customers(name,contact,phone,email,address) VALUES(?,?,?,?,?)');
    for (const item of state.customers) insertCustomer.run(item.name,item.contact,item.phone,item.email,item.address);
    const insertMachine = db.prepare('INSERT INTO machines(name,note) VALUES(?,?)');
    for (const item of state.machines) insertMachine.run(item.name,item.note);
    const insertStaff = db.prepare('INSERT INTO staff(name,role,sales_scope,active,sort_order) VALUES(?,?,?,?,?)');
    for (const item of state.staff) insertStaff.run(item.name,item.role,item.salesScope,item.active ? 1 : 0,item.sortOrder);
    const insertStaffAccount = db.prepare('INSERT INTO staff_accounts(staff_name,password_hash,updated_at) VALUES(?,?,?)');
    for (const account of existingStaffAccounts) if (state.staff.some(item => item.name === account.staff_name)) insertStaffAccount.run(account.staff_name,account.password_hash,account.updated_at);
    const insertWarranty = db.prepare('INSERT INTO warranty_cards(number,customer,machine) VALUES(?,?,?)');
    for (const item of state.warrantyCards) insertWarranty.run(item.number,item.customer,item.machine);
    const insertDepartment = db.prepare('INSERT INTO responsibility_departments(name,active) VALUES(?,?)');
    for (const item of state.responsibilityDepartments) insertDepartment.run(item.name,item.active ? 1 : 0);
    const insertReason = db.prepare('INSERT INTO responsibility_reasons(department,name,active) VALUES(?,?,?)');
    for (const item of state.responsibilityReasons) insertReason.run(item.department,item.name,item.active ? 1 : 0);
    db.prepare('COMMIT').run();
  } catch (error) {
    db.prepare('ROLLBACK').run();
    throw error;
  }
  return state;
}

function makeDatabaseBackup(kind = 'automatic') {
  const timestamp = new Date().toISOString().replaceAll(':','-');
  const file = path.join(BACKUP_DIR, kind === 'manual' ? `service-desk-manual-${timestamp}.sqlite` : `service-desk-${timestamp}.sqlite`);
  try {
    db.exec(`VACUUM INTO '${file.replaceAll("'", "''")}'`);
    const verification = new DatabaseSync(file);
    try {
      const result = verification.prepare('PRAGMA integrity_check').get();
      if (result.integrity_check !== 'ok') throw new Error('備份完整性檢查未通過。');
    } finally { verification.close(); }
    if (kind !== 'manual') pruneBackups();
    return file;
  } catch (error) {
    fs.rmSync(file, { force: true });
    throw error;
  }
}
function pruneBackups() {
  const files = fs.readdirSync(BACKUP_DIR).filter(name => /^service-desk-(?!manual-).*\.sqlite$/.test(name)).sort().reverse();
  for (const file of files.slice(BACKUP_RETENTION)) fs.rmSync(path.join(BACKUP_DIR, file), { force: true });
}
function scheduledBackupDate(date = new Date()) {
  const due = new Date(date);
  if (due.getHours() < 22) due.setDate(due.getDate() - 1);
  return `${due.getFullYear()}-${String(due.getMonth() + 1).padStart(2, '0')}-${String(due.getDate()).padStart(2, '0')}`;
}
function runScheduledBackup(date = new Date()) {
  const dueDate = scheduledBackupDate(date);
  if (setting('last_scheduled_backup_date') >= dueDate) return false;
  makeDatabaseBackup();
  setSetting('last_scheduled_backup_date', dueDate);
  return true;
}

const sessions = new Map();
const failedLogins = new Map();
function cleanupSessions() { const cutoff = Date.now(); for (const [token, session] of sessions) if (session.expiresAt <= cutoff) sessions.delete(token); }
function parseCookies(req) { return Object.fromEntries(String(req.headers.cookie || '').split(';').map(part => part.trim().split('=')).filter(pair => pair.length === 2).map(([key,...value]) => [key, decodeURIComponent(value.join('='))])); }
function sessionFrom(req) {
  cleanupSessions();
  const token = parseCookies(req).service_desk_session;
  const session = token && sessions.get(token);
  if (!session || session.expiresAt <= Date.now()) return null;
  if (![adminDisplayName(),'業務','售服'].includes(session.name) && !db.prepare('SELECT 1 FROM staff JOIN staff_accounts ON staff_accounts.staff_name=staff.name WHERE staff.name=? AND staff.active=1').get(session.name)) {
    sessions.delete(token);
    return null;
  }
  return session;
}
function roleFrom(req) { return sessionFrom(req)?.role || 'guest'; }
function nameFrom(req) { return sessionFrom(req)?.name || ''; }
function isAdmin(req) { return ['admin', 'sales'].includes(roleFrom(req)); }
function isSystemAdmin(req) { return roleFrom(req) === 'admin'; }
function send(res, status, body, headers = {}) { const payload = Buffer.from(typeof body === 'string' ? body : JSON.stringify(body)); res.writeHead(status, { 'Content-Type': typeof body === 'string' ? 'text/html; charset=utf-8' : 'application/json; charset=utf-8', 'Content-Length': payload.length, ...headers }); res.end(payload); }
function error(res, status, message) { send(res, status, { error: message }); }
function requireAdmin(req, res) { if (!isAdmin(req)) { error(res, 403, '需要管理者登入才能執行此操作。'); return false; } return true; }
function requireSystemAdmin(req, res) { if (!isSystemAdmin(req)) { error(res, 403, '只有系統管理者可以管理個人密碼。'); return false; } return true; }
function requireRole(req, res, ...roles) { if (!roles.includes(roleFrom(req))) { error(res, 403, '目前角色沒有此操作權限。'); return false; } return true; }
function readRawBody(req, maxBytes) { return new Promise((resolve, reject) => { const advertised = Number(req.headers['content-length'] || 0); if (advertised > maxBytes) return reject(new Error('上傳檔案過大。')); let size = 0; const chunks = []; let settled = false; req.on('data', chunk => { if (settled) return; size += chunk.length; if (size > maxBytes) { settled = true; reject(new Error('上傳檔案過大。')); return; } chunks.push(chunk); }); req.on('end', () => { if (!settled) { settled = true; resolve(Buffer.concat(chunks)); } }); req.on('error', error => { if (!settled) { settled = true; reject(error); } }); }); }
function readBody(req) { return readRawBody(req, MAX_JSON_BODY_BYTES).then(buffer => { try { return JSON.parse(buffer.toString('utf8') || '{}'); } catch { throw new Error('請提供有效的 JSON 資料。'); } }); }
function backupPayload() { return { format: 'service-desk-backup', version: 1, exportedAt: nowIso(), data: readState() }; }
function setSessionCookie(res, token, maxAge = SESSION_TTL_MS / 1000) { res.setHeader('Set-Cookie', `service_desk_session=${encodeURIComponent(token)}; Max-Age=${Math.floor(maxAge)}; Path=/; HttpOnly; SameSite=Lax`); }
function resourceItems(state, resource) { const map = { cases: 'cases', categories: 'categories', groups: 'groups', parts: 'parts', customers: 'customers', machines: 'machines', staff: 'staff' }; return map[resource] ? state[map[resource]] : null; }
function resourceKey(resource, item) { return resource === 'cases' ? item.id : resource === 'parts' ? item.sku : item.name; }
function sanitizeFileName(value) { return String(value || '附件').replace(/[<>:"/\\|?*\x00-\x1F]/g, '_').replace(/[. ]+$/g, '').slice(0, 160) || '附件'; }
function caseFolderName(item) { const date = String(item.serviceDate || item.reportDate || nowIso().slice(0, 10)).replace(/[^0-9-]/g, ''); return sanitizeFileName(`${item.customer}_${date}_${item.id}`); }
function getCaseById(id) { return db.prepare('SELECT id,customer,report_date AS reportDate,service_date AS serviceDate FROM cases WHERE id = ?').get(id) || null; }
function attachmentFolderForCase(item) { const existing = db.prepare('SELECT relative_path FROM case_attachments WHERE case_id = ? ORDER BY id LIMIT 1').get(item.id); if (existing?.relative_path) return path.join(ATTACHMENTS_DIR, path.dirname(existing.relative_path)); return path.join(ATTACHMENTS_DIR, caseFolderName(item)); }
function clientAttachmentFolderInfo(item) {
  if (!/^\\\\[^\\/:*?"<>|]+\\[^\\/:*?"<>|]+(?:\\[^\\/:*?"<>|]+)*$/.test(CLIENT_ATTACHMENT_ROOT)) throw new Error('SERVICE_DESK_CLIENT_ATTACHMENT_ROOT 必須是有效的 UNC 共用根目錄。');
  const localFolder = attachmentFolderForCase(item);
  const relativeFolder = path.relative(ATTACHMENTS_DIR, localFolder);
  const parts = relativeFolder.split(path.sep).filter(Boolean);
  if (!relativeFolder || path.isAbsolute(relativeFolder) || parts.length !== 1 || parts[0] === '.' || parts[0] === '..' || /[\\/:*?"<>|]/.test(parts[0])) throw new Error('案件附件資料夾名稱無效。');
  return { folderName: parts[0], clientPath: path.win32.join(CLIENT_ATTACHMENT_ROOT, parts[0]) };
}
function attachmentRecord(row) { return { id: row.id, originalName: row.original_name, mimeType: row.mime_type, size: row.size, uploadedAt: row.uploaded_at, uploadedBy: row.uploaded_by, messageId: row.message_id || null }; }
function listAttachments(caseId) { return db.prepare('SELECT id,original_name,mime_type,size,uploaded_at,uploaded_by,message_id FROM case_attachments WHERE case_id = ? ORDER BY uploaded_at,id').all(caseId).map(attachmentRecord); }
function listMessageAttachments(messageId) { return db.prepare('SELECT id,original_name,mime_type,size,uploaded_at,uploaded_by,message_id FROM case_attachments WHERE message_id = ? ORDER BY uploaded_at,id').all(messageId).map(attachmentRecord); }
function allowedAttachment(name, mime) {
  const extension = path.extname(String(name || '')).toLocaleLowerCase();
  const type = String(mime || '').toLocaleLowerCase();
  const mediaExtensions = new Set(['.jpg','.jpeg','.png','.gif','.webp','.bmp','.heic','.mp4','.mov','.avi','.mkv','.webm','.m4v','.3gp']);
  const documentTypes = { '.pdf':['application/pdf'], '.doc':['application/msword'], '.docx':['application/vnd.openxmlformats-officedocument.wordprocessingml.document'], '.xls':['application/vnd.ms-excel'], '.xlsx':['application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'], '.ppt':['application/vnd.ms-powerpoint'], '.pptx':['application/vnd.openxmlformats-officedocument.presentationml.presentation'] };
  return (mediaExtensions.has(extension) && (type.startsWith('image/') || type.startsWith('video/'))) || (documentTypes[extension]?.includes(type) || false);
}
function attachmentPath(row) { const root = path.resolve(ATTACHMENTS_DIR); const file = path.resolve(root, row.relative_path); if (file !== root && !file.startsWith(`${root}${path.sep}`)) throw new Error('附件路徑無效。'); return file; }
function deleteCaseAttachments(caseId, item = getCaseById(caseId)) { const rows = db.prepare('SELECT relative_path FROM case_attachments WHERE case_id = ?').all(caseId); const folders = new Set(rows.map(row => path.dirname(attachmentPath(row)))); if (item) folders.add(attachmentFolderForCase(item)); for (const row of rows) fs.rmSync(attachmentPath(row), { force: true }); for (const folder of folders) fs.rmSync(folder, { recursive: true, force: true }); }
function deleteCase(caseId) { const item = getCaseById(caseId); if (!item) return false; deleteCaseAttachments(caseId, item); db.prepare('DELETE FROM cases WHERE id = ?').run(caseId); return true; }

function caseRecord(id) { return db.prepare('SELECT * FROM cases WHERE id = ?').get(id); }
function caseJson(id) { return readState().cases.find(item => item.id === id); }
function transaction(work) {
  db.exec('BEGIN');
  try { const result = work(); db.exec('COMMIT'); return result; }
  catch (error) { db.exec('ROLLBACK'); throw error; }
}
function caseDraft(input) {
  const state = normalizeState({ cases: [input], categories: [], parts: [], customers: [], machines: [] });
  return state.cases[0];
}
const shippingFactories = new Set(['TJR','LVTJR','MASAKI','THTJR','INTJR']);
function validateShippingFactory(item) {
  if (!shippingFactories.has(item.shippingFactory)) throw new Error('請選擇有效的出貨工廠。');
}
function validateWarranty(item) {
  if (!item.warranty) return;
  const card = db.prepare('SELECT customer,machine FROM warranty_cards WHERE LOWER(number) = LOWER(?)').get(item.warranty);
  if (card && (card.customer !== item.customer || card.machine !== item.machine)) throw new Error('保修卡已綁定其他客戶或機型。');
}
function validateSalesOwner(item, currentOwner = '') {
  if (!item.owner || item.owner !== currentOwner && item.owner !== adminDisplayName() && !db.prepare('SELECT 1 FROM staff WHERE name=? AND active=1').get(item.owner)) throw new Error('請選擇啟用中的人員作為提案者。');
}
function assertSalesOwnsCase(current, role, name) {
  if (!current || role !== 'sales' || (current.assigned_to || current.owner) === String(name || '').trim()) return;
  const denied = new Error('只能修改自己負責的案件。'); denied.status = 403; throw denied;
}
function assertSalesStateCaseScope(input, role, name) {
  if (role !== 'sales') return;
  const currentCases = readState().cases;
  const incomingCases = Array.isArray(input?.cases) ? input.cases : [];
  const incomingById = new Map(incomingCases.map(item => [String(item.id), item]));
  if (incomingCases.length !== currentCases.length) {
    const denied = new Error('業務只能透過案件操作修改自己的案件。'); denied.status = 403; throw denied;
  }
  for (const current of currentCases) {
    const incoming = incomingById.get(current.id);
    if (!incoming || incoming.owner !== current.owner || json(incoming) !== json(current)) {
      const denied = new Error('業務只能透過案件操作修改自己的案件。'); denied.status = 403; throw denied;
    }
  }
}
function syncCaseMasters(item) {
  const customer = db.prepare('SELECT name FROM customers WHERE name = ? COLLATE NOCASE').get(item.customer);
  if (customer) item.customer = customer.name;
  else db.prepare('INSERT INTO customers(name,contact,phone,email,address) VALUES(?,?,?,?,?)').run(item.customer,item.contact,item.phone,item.email,item.address);
  const machine = db.prepare('SELECT name FROM machines WHERE name = ? COLLATE NOCASE').get(item.machine);
  if (machine) item.machine = machine.name;
  else db.prepare('INSERT INTO machines(name,note) VALUES(?,\'\')').run(item.machine);
}
function normalizeCaseCategories(input) {
  if (!Array.isArray(input)) throw new Error('問題類別資料格式不正確。');
  return [...new Set(input.map(String).map(name => name.trim()).filter(Boolean))];
}
function validateCaseCategories(categories, current = []) {
  const previousCategories = new Set(current);
  for (const name of categories) if (!previousCategories.has(name) && !db.prepare('SELECT 1 FROM categories WHERE name=?').get(name)) throw new Error(`問題類別「${name}」尚未由管理者建立。`);
  return categories;
}
function saveBusinessFields(item) {
  validateShippingFactory(item);
  validateWarranty(item);
  validateSalesOwner(item,caseRecord(item.id)?.owner);
  const previousCategories = db.prepare('SELECT category_name FROM case_categories WHERE case_id=?').all(item.id).map(row=>row.category_name);
  validateCaseCategories(item.categories, previousCategories);
  db.prepare('UPDATE cases SET customer=?,machine=?,contact=?,phone=?,email=?,shipping_factory=?,address=?,warranty=?,order_number=?,manufactured_date=?,improvement_unit=?,report_date=?,owner=?,description=?,is_test=?,updated=? WHERE id=?')
    .run(item.customer,item.machine,item.contact,item.phone,item.email,item.shippingFactory,item.address,item.warranty,item.orderNumber,item.manufacturedDate,item.improvementUnit,item.reportDate,item.owner,item.description,item.isTest ? 1 : 0,nowIso(),item.id);
  db.prepare('DELETE FROM case_categories WHERE case_id=?').run(item.id);
  const category = db.prepare('INSERT INTO case_categories(case_id,category_name) VALUES(?,?)');
  for (const name of [...new Set(item.categories)]) category.run(item.id,name);
  if (item.warranty) db.prepare('INSERT OR IGNORE INTO warranty_cards(number,customer,machine) VALUES(?,?,?)').run(item.warranty,item.customer,item.machine);
}
function saveServiceFields(id, input, currentStatus, currentHandler = '', currentPendingAction = '') {
  const serviceDate = String(input.serviceDate || '');
  const handling = String(input.handling || '');
  const status = normalizeCaseStatus(input.status || currentStatus);
  const handler = normalizeCurrentHandler(input.currentHandler || currentHandler, status);
  const pendingAction = normalizePendingAction(currentPendingAction || input.pendingAction, status, handler);
  const parts = Array.isArray(input.parts) ? input.parts.map(part => ({ sku: String(part.sku || ''), name: String(part.name || ''), method: String(part.method || ''), quantity: Math.max(1, Number(part.quantity) || 1), state: String(part.state || '待處理') })).filter(part => part.sku || part.name) : [];
  db.prepare('UPDATE cases SET service_date=?,handling=?,status=?,current_handler=?,pending_action=?,updated=? WHERE id=?').run(serviceDate,handling,status,handler,pendingAction,nowIso(),id);
  db.prepare('DELETE FROM case_parts WHERE case_id=?').run(id);
  const insert = db.prepare('INSERT INTO case_parts(case_id,sku,name,method,quantity,state) VALUES(?,?,?,?,?,?)');
  for (const part of parts) insert.run(id,part.sku,part.name,part.method,part.quantity,part.state);
}
const customerDataFields = ['customer','machine','contact','phone','email','address','warranty','orderNumber'];
function protectCustomerData(input, current, role) {
  if (role !== 'service') return input;
  for (const field of customerDataFields) {
    if (Object.prototype.hasOwnProperty.call(input, field) && String(input[field] ?? '') !== String(current[field] ?? '')) {
      const denied = new Error('售服不能修改客戶資料或訂單號碼。'); denied.status = 403; throw denied;
    }
  }
  return { ...input, ...Object.fromEntries(customerDataFields.map(field => [field, current[field]])) };
}
function createBusinessCase(input) {
  const item = caseDraft({ ...input, assignedTo: input.owner, status: 'processing' });
  if (caseRecord(item.id)) throw new Error('案件編號已存在，請重新建立。');
  transaction(() => {
    syncCaseMasters(item);
    db.prepare('INSERT INTO cases(id,customer,machine,description,updated,status,assigned_to) VALUES(?,?,?,?,?,?,?)').run(item.id,item.customer,item.machine,item.description,nowIso(),'processing',item.assignedTo);
    saveBusinessFields(item);
    saveServiceFields(item.id,{ ...item,currentHandler:'service',pendingAction:'service' },'processing','service','service');
  });
  return caseJson(item.id);
}
function updateBusinessCase(id, input, role = 'admin', name = '') {
  const current = caseRecord(id);
  if (!current) throw new Error('找不到案件。');
  assertSalesOwnsCase(current, role, name);
  const safeInput = role === 'sales' ? { ...protectCustomerData(input, current, role), owner: current.owner } : protectCustomerData(input, current, role);
  const item = caseDraft({ ...safeInput, id, status: current.status });
  transaction(() => { syncCaseMasters(item); saveBusinessFields(item); saveServiceFields(id,item,current.status,current.current_handler,current.pending_action); });
  return caseJson(id);
}
function updateServiceCase(id, input) {
  const current = caseRecord(id);
  if (!current) throw new Error('找不到案件。');
  transaction(() => saveServiceFields(id,input,current.status,current.current_handler,current.pending_action));
  return caseJson(id);
}
function saveCaseParts(id, input, role = 'admin', name = '') {
  const current = caseRecord(id);
  if (!current) throw new Error('找不到案件。');
  assertSalesOwnsCase(current, role, name);
  const parts = Array.isArray(input) ? input.map(part => ({ sku: String(part.sku || '').trim(), name: String(part.name || '').trim(), method: String(part.method || ''), quantity: Math.max(1, Number(part.quantity) || 1), state: String(part.state || '待處理') })).filter(part => part.sku || part.name) : [];
  if (parts.some(part => !part.sku || !part.name)) throw new Error('每筆零件都需要料號與名稱。');
  transaction(() => {
    db.prepare('DELETE FROM case_parts WHERE case_id=?').run(id);
    const insert = db.prepare('INSERT INTO case_parts(case_id,sku,name,method,quantity,state) VALUES(?,?,?,?,?,?)');
    for (const part of parts) insert.run(id,part.sku,part.name,part.method,part.quantity,part.state);
    db.prepare('UPDATE cases SET updated=? WHERE id=?').run(nowIso(),id);
  });
  return caseJson(id);
}
function saveCaseCategories(id, input, role = 'admin', name = '') {
  const current = caseRecord(id);
  if (!current) throw new Error('找不到案件。');
  assertSalesOwnsCase(current, role, name);
  if (normalizeCaseStatus(current.status) !== 'closed') { const denied = new Error('結案後才能填寫問題類別。'); denied.status = 409; throw denied; }
  const categories = normalizeCaseCategories(Array.isArray(input) ? input : input?.categories);
  const previousCategories = db.prepare('SELECT category_name FROM case_categories WHERE case_id=?').all(id).map(row=>row.category_name);
  validateCaseCategories(categories, previousCategories);
  transaction(() => {
    db.prepare('DELETE FROM case_categories WHERE case_id=?').run(id);
    const insert = db.prepare('INSERT INTO case_categories(case_id,category_name) VALUES(?,?)');
    for (const name of categories) insert.run(id,name);
    db.prepare('UPDATE cases SET updated=? WHERE id=?').run(nowIso(),id);
  });
  return caseJson(id);
}
function updateSharedCase(id, input, role = 'admin', name = '') {
  const current = caseRecord(id);
  if (!current) throw new Error('找不到案件。');
  assertSalesOwnsCase(current, role, name);
  if (input.expectedUpdated && input.expectedUpdated !== current.updated) { const conflict = new Error('案件已由其他人更新，請重新載入後再修改。'); conflict.status = 409; throw conflict; }
  const safeInput = role === 'sales' ? { ...protectCustomerData(input, current, role), owner: current.owner } : protectCustomerData(input, current, role);
  const item = caseDraft({ ...safeInput, id, status: current.status, currentHandler: safeInput.currentHandler || current.current_handler });
  transaction(() => {
    syncCaseMasters(item);
    saveBusinessFields(item);
    saveServiceFields(id,safeInput,current.status,current.current_handler,current.pending_action);
  });
  return caseJson(id);
}
const transitions = {
  submit: { from: ['processing'], to: 'processing', handler: 'service', pendingAction: 'service' },
  return_to_business: { from: ['processing'], to: 'processing', handler: 'sales', pendingAction: 'sales' },
  send_for_confirmation: { from: ['processing'], to: 'processing', handler: 'sales', pendingAction: 'sales' },
  close: { from: ['processing'], to: 'closed', handler: 'sales', pendingAction: 'none' },
  return_to_service: { from: ['processing'], to: 'processing', handler: 'service', pendingAction: 'service' },
};
function transitionCase(id, action, role, reason = '', handling = '', name = '', categoriesInput, responsibilityInput) {
  const current = caseRecord(id);
  if (!current) throw new Error('找不到案件。');
  assertSalesOwnsCase(current, role, name);
  if (action === 'close' && !['sales','admin'].includes(role)) { const denied = new Error('只有業務或管理者可以結案。'); denied.status = 403; throw denied; }
  const closingSummary = String(handling || '').trim();
  if (action === 'close' && !closingSummary) throw new Error('結案前請填寫處理情況。');
  const change = transitions[action];
  if (!change || !change.from.includes(normalizeCaseStatus(current.status))) throw new Error('目前案件狀態不允許這項操作。');
  const previousCategories = db.prepare('SELECT category_name FROM case_categories WHERE case_id=?').all(id).map(row=>row.category_name);
  const categories = action === 'close' && categoriesInput !== undefined ? validateCaseCategories(normalizeCaseCategories(categoriesInput),previousCategories) : null;
  const previousResponsibility = jsonArray(current.responsibility);
  const responsibility = action === 'close' && responsibilityInput !== undefined
    ? validateResponsibility(Array.isArray(responsibilityInput) && responsibilityInput.every(entry => typeof entry === 'string')
      ? normalizeCaseCategories(responsibilityInput).map(department => previousResponsibility.find(entry => entry.department === department) || {department,reasons:[]})
      : responsibilityInput,previousResponsibility)
    : null;
  const returnReason = action === 'return_to_service' ? String(reason || '') : action === 'submit' ? '' : current.return_reason;
  transaction(() => {
    db.prepare('UPDATE cases SET status=?,current_handler=?,pending_action=?,handling=?,return_reason=?,responsibility=?,updated=? WHERE id=?').run(change.to,change.handler || current.current_handler,change.pendingAction || normalizePendingAction(current.pending_action,change.to,change.handler || current.current_handler),action === 'close' ? closingSummary : current.handling,returnReason,json(responsibility ?? previousResponsibility),nowIso(),id);
    if (categories !== null) {
      db.prepare('DELETE FROM case_categories WHERE case_id=?').run(id);
      const insert = db.prepare('INSERT INTO case_categories(case_id,category_name) VALUES(?,?)');
      for (const category of categories) insert.run(id,category);
    }
  });
  return caseJson(id);
}
function validatePerson(name, existingName = '') {
  if (name === '客戶' || name && name === existingName) return name;
  if (!db.prepare('SELECT 1 FROM staff WHERE name=? AND active=1').get(name)) throw new Error('請從啟用中的業務或售服人員清單選擇。');
  return name;
}
function saveInquiry(caseId, input, role, inquiryId = null) {
  if (!caseRecord(caseId)) throw new Error('找不到案件。');
  const existing = inquiryId ? db.prepare('SELECT * FROM case_inquiries WHERE id=? AND case_id=?').get(inquiryId,caseId) : null;
  if (inquiryId && !existing) throw new Error('找不到問答紀錄。');
  const asker = validatePerson(String(input.asker || ''), existing?.asker);
  const respondent = input.respondent ? validatePerson(String(input.respondent), existing?.respondent) : '';
  const question = String(input.question || '').trim();
  if (!question) throw new Error('請填寫問題或內部事項。');
  const answer = String(input.answer || '');
  const askedAt = String(input.askedAt || nowIso());
  if (existing) db.prepare('UPDATE case_inquiries SET asked_at=?,asker=?,respondent=?,question=?,answer=? WHERE id=?').run(askedAt,asker,respondent,question,answer,inquiryId);
  else inquiryId = Number(db.prepare('INSERT INTO case_inquiries(case_id,asked_at,asker,respondent,question,answer,created_by_role) VALUES(?,?,?,?,?,?,?)').run(caseId,askedAt,asker,respondent,question,answer,role).lastInsertRowid);
  return db.prepare('SELECT id,asked_at AS askedAt,asker,respondent,question,answer,created_by_role AS createdByRole FROM case_inquiries WHERE id=?').get(inquiryId);
}
function lineNotificationConfig() {
  const token = String(process.env.SERVICE_DESK_LINE_CHANNEL_ACCESS_TOKEN || '').trim();
  const target = String(process.env.SERVICE_DESK_LINE_NOTIFICATION_TARGET_ID || '').trim() || persistedLineWebhookTarget();
  return token && target ? { token, target } : null;
}
function lineWebhookTargetFile() {
  return path.resolve(String(process.env.SERVICE_DESK_LINE_WEBHOOK_TARGET_FILE || path.join(DATA_DIR, 'line-webhook-target-id.txt')));
}
function persistedLineWebhookTarget() {
  try {
    const target = fs.readFileSync(lineWebhookTargetFile(), 'utf8').trim();
    return target.length <= 256 ? target : '';
  } catch {
    return '';
  }
}
function validLineWebhookSignature(rawBody, signature, secret) {
  const expected = crypto.createHmac('sha256', secret).update(rawBody).digest('base64');
  const providedBuffer = Buffer.from(String(signature || ''), 'utf8');
  const expectedBuffer = Buffer.from(expected, 'utf8');
  return providedBuffer.length === expectedBuffer.length && crypto.timingSafeEqual(providedBuffer, expectedBuffer);
}
function captureLineWebhookTarget(groupId) {
  const target = String(groupId || '').trim();
  if (!target || String(process.env.SERVICE_DESK_LINE_NOTIFICATION_TARGET_ID || '').trim()) return;
  const targetFile = lineWebhookTargetFile();
  try {
    if (!fs.existsSync(targetFile)) fs.writeFileSync(targetFile, `${target}\n`, { encoding: 'utf8', mode: 0o600 });
    const savedTarget = fs.readFileSync(targetFile, 'utf8').trim();
    if (savedTarget === target) process.env.SERVICE_DESK_LINE_NOTIFICATION_TARGET_ID = savedTarget;
  } catch {
    // Do not expose or log a LINE target ID when protected local storage is unavailable.
  }
}
function handleLineWebhook(req, res) {
  const secret = String(process.env.SERVICE_DESK_LINE_CHANNEL_SECRET || '').trim();
  if (!secret) return error(res, 503, 'LINE webhook 尚未設定。');
  return readRawBody(req, LINE_WEBHOOK_MAX_BYTES).then(rawBody => {
    if (!validLineWebhookSignature(rawBody, req.headers['x-line-signature'], secret)) return error(res, 401, 'LINE webhook 簽章無效。');
    let payload;
    try { payload = JSON.parse(rawBody.toString('utf8') || '{}'); } catch { return error(res, 400, 'LINE webhook JSON 無效。'); }
    if (!Array.isArray(payload.events)) return error(res, 400, 'LINE webhook 缺少 events。');
    for (const event of payload.events) {
      if (!['join', 'memberJoined', 'message'].includes(event?.type)) continue;
      if (event?.source?.type === 'group' && event.source.groupId) captureLineWebhookTarget(event.source.groupId);
    }
    return send(res, 200, { ok: true });
  }).catch(e => error(res, 400, e.message));
}
function lineNotificationText(item, message) {
  const roleLabel = { admin:'管理者', sales:'業務', service:'售服' }[message.authorRole] || '使用者';
  if (message.type === 'case-created') return `🔔「${roleLabel}」已建立案件🔔\n案件：${item.id}\n請查看系統。`;
  if (message.type === 'case-manual-notification') return `💬「${roleLabel}」有留言💬\n案件：${item.id}\n請查看系統。`;
  return `💬「${roleLabel}」已回覆案件💬\n案件：${item.id}\n請查看系統。`;
}
async function sendLineNotification(item, message) {
  const config = lineNotificationConfig();
  if (!config) return { sent:false, reason:'not-configured' };
  const response = await fetch(LINE_PUSH_ENDPOINT, {
    method:'POST',
    headers:{ 'Content-Type':'application/json', Authorization:`Bearer ${config.token}` },
    body:JSON.stringify({ to:config.target, messages:[{ type:'text', text:lineNotificationText(item,message) }] })
  });
  if (!response.ok) throw new Error(`LINE 通知傳送失敗（${response.status}）。`);
  return { sent:true };
}
function saveMessage(caseId, input, role, name) {
  if (!caseRecord(caseId)) throw new Error('找不到案件。');
  const content = String(input.content || '').trim();
  if (!content) throw new Error('請輸入留言內容。');
  if (content.length > 5000) throw new Error('留言最多 5000 個字元。');
  const authorName = String(name || '').trim() || (role === 'admin' ? adminDisplayName() : ({ sales:'業務', service:'售服' }[role] || '使用者'));
  const createdAt = nowIso();
  const messageId = Number(db.prepare('INSERT INTO case_messages(case_id,created_at,author_name,author_role,content) VALUES(?,?,?,?,?)').run(caseId,createdAt,authorName,role,content).lastInsertRowid);
  db.prepare('UPDATE cases SET updated=? WHERE id=?').run(createdAt,caseId);
  return db.prepare('SELECT id,created_at AS createdAt,author_name AS authorName,author_role AS authorRole,content FROM case_messages WHERE id=?').get(messageId);
}
function updateMessage(caseId, messageId, input, role, name) {
  const existing = db.prepare('SELECT * FROM case_messages WHERE id=? AND case_id=?').get(messageId,caseId);
  if (!existing) throw new Error('找不到留言。');
  if (existing.author_role !== role || existing.author_name !== String(name || '').trim()) {
    const denied = new Error('只能編輯自己送出的留言。'); denied.status = 403; throw denied;
  }
  const content = String(input.content || '').trim();
  if (!content) throw new Error('請輸入留言內容。');
  if (content.length > 5000) throw new Error('留言最多 5000 個字元。');
  db.prepare('UPDATE case_messages SET content=? WHERE id=? AND case_id=?').run(content,messageId,caseId);
  db.prepare('UPDATE cases SET updated=? WHERE id=?').run(nowIso(),caseId);
  return db.prepare('SELECT id,created_at AS createdAt,author_name AS authorName,author_role AS authorRole,content FROM case_messages WHERE id=?').get(messageId);
}
function validateResponsibility(input, current = []) {
  if (!Array.isArray(input)) throw new Error('責任歸屬資料格式不正確。');
  if (input.length > 5) throw new Error('一筆案件最多只能新增 5 組責任歸屬。');
  const selections = new Map();
  input.forEach(entry => {
    const department = String(entry.department || '').trim();
    const wasSelected = current.some(item => item.department === department);
    if (!department || !db.prepare('SELECT 1 FROM responsibility_departments WHERE name=? AND active=1').get(department) && !wasSelected) throw new Error('責任部門未啟用或不存在。');
    const reasons = [...new Set((Array.isArray(entry.reasons) ? entry.reasons : []).map(String).map(reason => reason.trim()).filter(Boolean))];
    for (const reason of reasons) if (!db.prepare('SELECT 1 FROM responsibility_reasons WHERE department=? AND name=? AND active=1').get(department,reason) && !current.some(item => item.department === department && item.reasons.includes(reason))) throw new Error(`「${department}」沒有啟用的原因「${reason}」。`);
    if (!selections.has(department)) selections.set(department, new Set());
    for (const reason of reasons) selections.get(department).add(reason);
  });
  return [...selections].map(([department,reasons]) => ({ department, reasons:[...reasons] }));
}

function route(req, res) {
  const parsed = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const pathname = parsed.pathname;
  if (req.method === 'POST' && pathname === '/line/webhook') return handleLineWebhook(req, res);
  if (req.method === 'GET' && pathname === '/api/health') return send(res, 200, { ok: true, service: 'service-desk', time: nowIso() });
  if (req.method === 'GET' && pathname === '/api/session') { const role = roleFrom(req); return send(res, 200, { authenticated: role !== 'guest', role, name:nameFrom(req) }); }
  if (req.method === 'GET' && pathname === '/api/admin-profile') { if (!requireSystemAdmin(req,res)) return; return send(res,200,{ data:{ name:adminDisplayName() } }); }
  if (req.method === 'PUT' && pathname === '/api/admin-profile') {
    if (!requireSystemAdmin(req,res)) return;
    return readBody(req).then(body => {
      const name = String(body.name || '').trim();
      if (!name || name.length > 80) return error(res,400,'系統管理者名稱需為 1 到 80 個字元。');
      if (db.prepare('SELECT 1 FROM staff WHERE name=?').get(name)) return error(res,400,'此名稱已由其他人員使用，請改用不同名稱。');
      const previousName = adminDisplayName();
      setSetting('admin_display_name',name);
      for (const session of sessions.values()) if (session.role === 'admin' && session.name === previousName) session.name = name;
      return send(res,200,{ data:{ name } });
    }).catch(e => error(res,400,e.message));
  }
  if (req.method === 'GET' && pathname === '/api/login-names') {
    const people = db.prepare('SELECT staff.name,staff.role,staff.sales_scope AS salesScope FROM staff JOIN staff_accounts ON staff_accounts.staff_name=staff.name WHERE staff.active=1 ORDER BY staff.sort_order,name').all();
    return send(res, 200, { data:[{name:adminDisplayName(),role:'admin',salesScope:'domestic',bootstrap:true}, ...people] });
  }
  if (req.method === 'POST' && pathname === '/api/login') return readBody(req).then(body => {
    const address = req.socket.remoteAddress || 'unknown'; const attempt = failedLogins.get(address) || { count: 0, blockedUntil: 0 };
    if (attempt.blockedUntil > Date.now()) return error(res, 429, '登入嘗試過於頻繁，請稍後再試。');
    const password = String(body.password || '');
    const loginName = String(body.name || '').trim();
    let role = ['admin','sales','service'].includes(body.role) ? body.role : 'admin';
    let name = role === 'admin' ? adminDisplayName() : role === 'sales' ? '業務' : '售服';
    let passwordHash = setting(`${role}_password_hash`);
    if (loginName && loginName !== adminDisplayName()) {
      const account = db.prepare('SELECT staff.name,staff.role,staff_accounts.password_hash FROM staff JOIN staff_accounts ON staff_accounts.staff_name=staff.name WHERE staff.name=? AND staff.active=1').get(loginName);
      if (account) { role = account.role; name = account.name; passwordHash = account.password_hash; }
      else passwordHash = '';
    }
    if (!verifyPassword(password, passwordHash)) {
      attempt.count += 1; if (attempt.count >= 5) { attempt.count = 0; attempt.blockedUntil = Date.now() + 60_000; } failedLogins.set(address, attempt);
      return setTimeout(() => error(res, 401, '此角色密碼不正確，或尚未設定。'), 350);
    }
    failedLogins.delete(address); const token = crypto.randomBytes(32).toString('hex'); sessions.set(token, { role, name, expiresAt: Date.now() + SESSION_TTL_MS }); setSessionCookie(res, token); return send(res, 200, { authenticated: true, role, name });
  }).catch(e => error(res, 400, e.message));
  if (req.method === 'POST' && pathname === '/api/logout') { const token = parseCookies(req).service_desk_session; if (token) sessions.delete(token); setSessionCookie(res, '', 0); return send(res, 200, { authenticated: false, role: 'guest' }); }
  if (req.method === 'POST' && pathname === '/api/password/change') {
    const session = sessionFrom(req); if (!session) return error(res,403,'請先登入。');
    return readBody(req).then(body => {
      const currentPassword = String(body.currentPassword || ''); const newPassword = String(body.newPassword || '');
      if (!isEightDigitPassword(newPassword)) return error(res,400,'新密碼必須是 8 位數字。');
      const hash = session.name === adminDisplayName() ? setting('admin_password_hash') : db.prepare('SELECT password_hash FROM staff_accounts WHERE staff_name=?').get(session.name)?.password_hash;
      if (!verifyPassword(currentPassword,hash)) return error(res,400,'目前密碼不正確。');
      if (session.name === adminDisplayName()) setSetting('admin_password_hash',hashPassword(newPassword));
      else db.prepare('UPDATE staff_accounts SET password_hash=?,updated_at=? WHERE staff_name=?').run(hashPassword(newPassword),nowIso(),session.name);
      for (const [token,entry] of sessions) if (entry.name === session.name) sessions.delete(token);
      return send(res,200,{ data:{ updated:true } });
    }).catch(e => error(res,400,e.message));
  }
  if (req.method === 'GET' && pathname === '/api/passwords') { if (!requireAdmin(req,res)) return; return send(res,200,{ data: { sales: Boolean(setting('sales_password_hash')), service: Boolean(setting('service_password_hash')) } }); }
  const passwordMatch = pathname.match(/^\/api\/passwords\/(sales|service)$/);
  if (passwordMatch && req.method === 'PUT') {
    if (!requireAdmin(req,res)) return;
    return readBody(req).then(body => {
      const password = String(body.password || '');
      if (password.length < 8) return error(res,400,'共用密碼至少需要 8 個字元。');
      setSetting(`${passwordMatch[1]}_password_hash`,hashPassword(password));
      for (const [token,session] of sessions) if (session.role === passwordMatch[1]) sessions.delete(token);
      return send(res,200,{ data: { updated: true } });
    }).catch(e => error(res,400,e.message));
  }
  const staffPasswordMatch = pathname.match(/^\/api\/staff\/([^/]+)\/password$/);
  if (staffPasswordMatch && req.method === 'PUT') {
    if (!requireSystemAdmin(req,res)) return;
    const name = decodeURIComponent(staffPasswordMatch[1]);
    return readBody(req).then(body => {
      const password = String(body.password || '');
      if (!isEightDigitPassword(password)) return error(res,400,'個人密碼必須是 8 位數字。');
      if (!db.prepare('SELECT 1 FROM staff WHERE name=? AND active=1').get(name)) return error(res,404,'找不到啟用中的人員。');
      db.prepare('INSERT INTO staff_accounts(staff_name,password_hash,updated_at) VALUES(?,?,?) ON CONFLICT(staff_name) DO UPDATE SET password_hash=excluded.password_hash,updated_at=excluded.updated_at').run(name,hashPassword(password),nowIso());
      for (const [token,session] of sessions) if (session.name === name) sessions.delete(token);
      return send(res,200,{ data:{ name, loginEnabled:true } });
    }).catch(e => error(res,400,e.message));
  }
  if (req.method === 'GET' && pathname === '/api/state') return send(res, 200, { data: readState(), revision: stateRevision() });
  if (req.method === 'GET' && pathname === '/api/analysis/responsibility') return send(res, 200, { data: responsibilityAnalysis({ keyword:parsed.searchParams.get('keyword'), department:parsed.searchParams.get('department'), detailDepartment:parsed.searchParams.get('detailDepartment'), page:parsed.searchParams.get('page'), pageSize:parsed.searchParams.get('pageSize') }) });
  if (req.method === 'PUT' && pathname === '/api/state') { if (!requireAdmin(req, res)) return; return readBody(req).then(body => {
    if (body.revision && body.revision !== stateRevision()) return error(res,409,'資料已由其他人更新，請重新載入後再修改。');
    const input = body.data || body;
    assertSalesStateCaseScope(input,roleFrom(req),nameFrom(req));
    const existingCaseIds = new Set(db.prepare('SELECT id FROM cases').all().map(row => row.id));
    for (const item of input.cases || []) if (!existingCaseIds.has(item.id)) validateShippingFactory(item);
    const data = replaceState(input);
    for (const item of data.cases) {
      if (!existingCaseIds.has(item.id)) void sendLineNotification(item,{ type:'case-created', authorRole:roleFrom(req) }).catch(error => console.error('LINE 通知失敗：',error.message));
    }
    return send(res,200,{ data, revision: stateRevision() });
  }).catch(e => error(res, 400, e.message)); }
  if (req.method === 'GET' && pathname === '/api/cases') return send(res, 200, { data: readState().cases });
  if (req.method === 'POST' && pathname === '/api/cases') {
    if (!requireRole(req,res,'sales','service','admin')) return;
    return readBody(req).then(body => {
      const input = { ...(body.data || body) };
      if (nameFrom(req)) input.owner = nameFrom(req);
      const created = createBusinessCase(input);
      void sendLineNotification(created,{ type:'case-created', authorRole:roleFrom(req) }).catch(error => console.error('LINE 通知失敗：',error.message));
      return send(res,201,{ data: created });
    }).catch(e => error(res,400,e.message));
  }
  const caseActionMatch = pathname.match(/^\/api\/cases\/([^/]+)\/(edit|business|service|parts|categories|transition|responsibility|inquiries|messages|notify|assign)(?:\/(\d+))?$/);
  if (caseActionMatch) {
    const [,encodedId,action,inquiryId] = caseActionMatch;
    const id = decodeURIComponent(encodedId);
    const role = roleFrom(req);
    if (action === 'edit' && req.method === 'PUT') { if (!requireRole(req,res,'sales','service','admin')) return; return readBody(req).then(body => send(res,200,{ data: updateSharedCase(id,body.data || body,roleFrom(req),nameFrom(req)) })).catch(e => error(res,e.status || 400,e.message)); }
    if (action === 'business' && req.method === 'PUT') { if (!requireRole(req,res,'sales','service','admin')) return; return readBody(req).then(body => send(res,200,{ data: updateBusinessCase(id,body.data || body,roleFrom(req),nameFrom(req)) })).catch(e => error(res,e.status || 400,e.message)); }
    if (action === 'service' && req.method === 'PUT') { if (!requireRole(req,res,'sales','service','admin')) return; return readBody(req).then(body => { const current = caseRecord(id); if (!current) return error(res,404,'找不到案件。'); assertSalesOwnsCase(current,role,nameFrom(req)); return send(res,200,{ data: updateServiceCase(id,body.data || body) }); }).catch(e => error(res,e.status || 400,e.message)); }
    if (action === 'parts' && req.method === 'PUT') { if (!requireRole(req,res,'sales','service','admin')) return; return readBody(req).then(body => send(res,200,{ data: saveCaseParts(id,body.data || body.parts || body,role,nameFrom(req)) })).catch(e => error(res,e.status || 400,e.message)); }
    if (action === 'categories' && req.method === 'PUT') { if (!requireRole(req,res,'sales','service','admin')) return; return readBody(req).then(body => send(res,200,{ data: saveCaseCategories(id,body.data || body.categories || body,role,nameFrom(req)) })).catch(e => error(res,e.status || 400,e.message)); }
    if (action === 'transition' && req.method === 'POST') { if (!requireRole(req,res,'sales','service','admin')) return; return readBody(req).then(body => { try { return send(res,200,{ data: transitionCase(id,body.action,role,body.reason,body.handling,nameFrom(req),body.categories,body.responsibility ?? body.departments) }); } catch (e) { return error(res,e.status || 400,e.message); } }).catch(e => error(res,e.status || 400,e.message)); }
    if (action === 'notify' && req.method === 'POST') { if (!requireRole(req,res,'sales','service','admin')) return; const item = getCaseById(id); if (!item) return error(res,404,'找不到案件。'); void sendLineNotification(item,{ type:'case-manual-notification',authorRole:role }).catch(error => console.error('LINE 通知失敗：',error.message)); return send(res,202,{ ok:true }); }
    if (action === 'assign' && req.method === 'PUT') { if (!requireSystemAdmin(req,res)) return; return readBody(req).then(body => { const assignedTo=String(body.assignedTo || '').trim(); if (!db.prepare('SELECT 1 FROM staff WHERE name=? AND active=1').get(assignedTo)) return error(res,400,'請選擇啟用中的人員。'); if (!caseRecord(id)) return error(res,404,'找不到案件。'); db.prepare('UPDATE cases SET assigned_to=?,updated=? WHERE id=?').run(assignedTo,nowIso(),id); return send(res,200,{data:caseJson(id)}); }).catch(e=>error(res,400,e.message)); }
    if (action === 'responsibility' && req.method === 'PUT') {
      if (!requireRole(req,res,'sales','service','admin')) return;
      return readBody(req).then(body => {
        const current = caseRecord(id); if (!current) return error(res,404,'找不到案件。');
        assertSalesOwnsCase(current,role,nameFrom(req));
        if (current.status !== 'closed') return error(res,409,'結案後才能填寫責任歸屬。');
        const value = validateResponsibility(body.data || body,jsonArray(current.responsibility));
        db.prepare('UPDATE cases SET responsibility=?,updated=? WHERE id=?').run(json(value),nowIso(),id);
        return send(res,200,{ data: caseJson(id) });
      }).catch(e => error(res,e.status || 400,e.message));
    }
    if (action === 'inquiries') {
      if (req.method === 'GET' && !inquiryId) return caseRecord(id) ? send(res,200,{ data: caseJson(id).inquiries }) : error(res,404,'找不到案件。');
      if (!requireRole(req,res,'sales','service','admin')) return;
      if (req.method === 'POST' && !inquiryId) return readBody(req).then(body => { assertSalesOwnsCase(caseRecord(id),role,nameFrom(req)); return send(res,201,{ data: saveInquiry(id,body.data || body,role) }); }).catch(e => error(res,e.status || 400,e.message));
      if (req.method === 'PUT' && inquiryId) {
        const existing = db.prepare('SELECT created_by_role FROM case_inquiries WHERE id=? AND case_id=?').get(Number(inquiryId),id);
        if (!existing) return error(res,404,'找不到問答紀錄。');
        return readBody(req).then(body => { assertSalesOwnsCase(caseRecord(id),role,nameFrom(req)); return send(res,200,{ data: saveInquiry(id,body.data || body,role,Number(inquiryId)) }); }).catch(e => error(res,e.status || 400,e.message));
      }
      if (req.method === 'DELETE' && inquiryId) {
        const existing = db.prepare('SELECT created_by_role FROM case_inquiries WHERE id=? AND case_id=?').get(Number(inquiryId),id);
        if (!existing) return error(res,404,'找不到問答紀錄。');
        assertSalesOwnsCase(caseRecord(id),role,nameFrom(req));
        db.prepare('DELETE FROM case_inquiries WHERE id=?').run(Number(inquiryId));
        return send(res,200,{ data: { deleted: true } });
      }
    }
    if (action === 'messages') {
      if (req.method === 'GET' && !inquiryId) return caseRecord(id) ? send(res,200,{ data: caseJson(id).messages }) : error(res,404,'找不到案件。');
      if (!requireRole(req,res,'sales','service','admin')) return;
      if (req.method === 'POST') return readBody(req).then(body => send(res,201,{ data: saveMessage(id,body.data || body,role,nameFrom(req)) })).catch(e => error(res,400,e.message));
      if (req.method === 'PUT' && inquiryId) return readBody(req).then(body => send(res,200,{ data: updateMessage(id,Number(inquiryId),body.data || body,role,nameFrom(req)) })).catch(e => error(res,e.status || 400,e.message));
      if (inquiryId) return error(res,405,'留言只允許編輯內容，不能刪除。');
    }
  }
  const caseMatch = pathname.match(/^\/api\/cases\/([^/]+)$/);
  if (caseMatch && req.method === 'GET') { const item = readState().cases.find(entry => entry.id === decodeURIComponent(caseMatch[1])); return item ? send(res, 200, { data: item }) : error(res, 404, '找不到案件。'); }
  if (caseMatch && req.method === 'DELETE') { if (!requireSystemAdmin(req, res)) return; return deleteCase(decodeURIComponent(caseMatch[1])) ? send(res, 200, { data: { deleted: true } }) : error(res, 404, '找不到案件。'); }
  const attachmentCollectionMatch = pathname.match(/^\/api\/cases\/([^/]+)\/attachments$/);
  if (attachmentCollectionMatch && req.method === 'GET') { const caseId = decodeURIComponent(attachmentCollectionMatch[1]); if (!getCaseById(caseId)) return error(res, 404, '找不到案件。'); return send(res, 200, { data: listAttachments(caseId) }); }
  if (attachmentCollectionMatch && req.method === 'POST') {
    if (!requireRole(req,res,'admin','sales','service')) return;
    const caseId = decodeURIComponent(attachmentCollectionMatch[1]); const caseRecordItem = caseRecord(caseId); const item = getCaseById(caseId); if (!item) return error(res, 404, '找不到案件。');
    const encodedName = String(req.headers['x-file-name'] || '附件'); let decodedName = encodedName; try { decodedName = decodeURIComponent(encodedName); } catch { /* keep the raw header when it is not URI encoded */ } const originalName = sanitizeFileName(decodedName); const mimeType = String(req.headers['x-file-type'] || req.headers['content-type'] || '');
    if (!allowedAttachment(originalName, mimeType)) return error(res, 400, '只允許上傳圖片、影片、Word、Excel、PowerPoint 或 PDF 檔案。');
    const rawMessageId = parsed.searchParams.get('messageId'); const messageId = rawMessageId === null ? null : Number(rawMessageId);
    if (rawMessageId !== null && (!Number.isInteger(messageId) || messageId < 1)) return error(res, 400, '留言編號無效。');
    if (messageId === null) assertSalesOwnsCase(caseRecordItem,roleFrom(req),nameFrom(req));
    if (messageId !== null) {
      const message = db.prepare('SELECT author_name,author_role FROM case_messages WHERE id=? AND case_id=?').get(messageId,caseId);
      if (!message) return error(res, 404, '找不到要附檔的留言。');
      if (message.author_role !== roleFrom(req) || message.author_name !== nameFrom(req)) return error(res, 403, '只能替自己送出的留言附檔。');
    }
    return readRawBody(req, MAX_ATTACHMENT_BYTES).then(buffer => {
      const folder = attachmentFolderForCase(item); fs.mkdirSync(folder, { recursive: true });
      const storedName = `${Date.now()}-${crypto.randomBytes(5).toString('hex')}-${originalName}`; const filePath = path.join(folder, storedName); const relativePath = path.relative(ATTACHMENTS_DIR, filePath);
      fs.writeFileSync(filePath, buffer);
      try { const uploadedAt = nowIso(); const result = db.prepare('INSERT INTO case_attachments(case_id,message_id,original_name,stored_name,relative_path,mime_type,size,uploaded_at,uploaded_by) VALUES(?,?,?,?,?,?,?,?,?)').run(caseId, messageId, originalName, storedName, relativePath, mimeType, buffer.length, uploadedAt, roleFrom(req)); return send(res, 201, { data: { id: result.lastInsertRowid, messageId, originalName, mimeType, size: buffer.length, uploadedAt, uploadedBy: roleFrom(req) } }); } catch (error) { fs.rmSync(filePath, { force: true }); throw error; }
    }).catch(e => error(res, 400, e.message));
  }
  const attachmentDownloadMatch = pathname.match(/^\/api\/cases\/([^/]+)\/attachments\/(\d+)$/);
  if (attachmentDownloadMatch && req.method === 'GET') {
    const caseId = decodeURIComponent(attachmentDownloadMatch[1]); const row = db.prepare('SELECT * FROM case_attachments WHERE id = ? AND case_id = ?').get(Number(attachmentDownloadMatch[2]), caseId); if (!row) return error(res, 404, '找不到附件。');
    const filePath = attachmentPath(row); if (!fs.existsSync(filePath)) return error(res, 404, '附件檔案不存在。'); const stat = fs.statSync(filePath); const inline = parsed.searchParams.get('inline') === '1' && /^(image|video)\//.test(String(row.mime_type || '')); res.writeHead(200, { 'Content-Type': row.mime_type, 'Content-Length': stat.size, 'Content-Disposition': `${inline ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeURIComponent(row.original_name)}`, 'Cache-Control': 'no-store' }); return fs.createReadStream(filePath).pipe(res);
  }
  if (attachmentDownloadMatch && req.method === 'DELETE') {
    if (!requireRole(req,res,'admin','sales','service')) return; const caseId = decodeURIComponent(attachmentDownloadMatch[1]); const row = db.prepare('SELECT * FROM case_attachments WHERE id = ? AND case_id = ?').get(Number(attachmentDownloadMatch[2]), caseId); if (!row) return error(res, 404, '找不到附件。');
    if (row.message_id) {
      const message = db.prepare('SELECT author_name,author_role FROM case_messages WHERE id=? AND case_id=?').get(row.message_id,caseId);
      if (!message || message.author_role !== roleFrom(req) || message.author_name !== nameFrom(req)) return error(res, 403, '只能移除自己留言中的附件。');
    } else assertSalesOwnsCase(caseRecord(caseId),roleFrom(req),nameFrom(req));
    const filePath = attachmentPath(row); fs.rmSync(filePath, { force: true }); db.prepare('DELETE FROM case_attachments WHERE id = ?').run(row.id); db.prepare('UPDATE cases SET updated=? WHERE id=?').run(nowIso(),caseId); return send(res, 200, { data: { deleted: true } });
  }
  const clientFolderMatch = pathname.match(/^\/api\/cases\/([^/]+)\/attachments\/client-folder$/);
  if (clientFolderMatch && req.method === 'POST') {
    if (!requireRole(req,res,'admin','sales','service')) return;
    const caseId = decodeURIComponent(clientFolderMatch[1]); const item = getCaseById(caseId);
    if (!item) return error(res, 404, '找不到案件。');
    try {
      fs.mkdirSync(attachmentFolderForCase(item), { recursive: true });
      return send(res, 200, { data: clientAttachmentFolderInfo(item) });
    } catch (error) { return error(res, error.status || 400, error.message); }
  }
  const openFolderMatch = pathname.match(/^\/api\/cases\/([^/]+)\/attachments\/open-folder$/);
  if (openFolderMatch && req.method === 'POST') {
    if (!requireRole(req,res,'admin','sales','service')) return; const caseId = decodeURIComponent(openFolderMatch[1]); const item = getCaseById(caseId); if (!item) return error(res, 404, '找不到案件。'); if (process.platform !== 'win32') return error(res, 501, '只有 Windows 伺服器可以使用開啟資料夾功能。'); const folder = attachmentFolderForCase(item); fs.mkdirSync(folder, { recursive: true }); try { const child = spawn('explorer.exe', [folder], { detached: true, stdio: 'ignore' }); child.unref(); return send(res, 200, { data: { opened: true } }); } catch (error) { return error(res, 500, `無法開啟伺服器資料夾：${error.message}`); }
  }
  const resourceMatch = pathname.match(/^\/api\/(cases|categories|groups|parts|customers|machines|staff)(?:\/([^/]+))?$/);
  if (resourceMatch && req.method === 'GET') {
    const state = readState(); const items = resourceItems(state, resourceMatch[1]);
    if (!resourceMatch[2]) return send(res, 200, { data: items });
    const item = items.find(entry => resourceKey(resourceMatch[1], entry) === decodeURIComponent(resourceMatch[2]));
    return item ? send(res, 200, { data: item }) : error(res, 404, '找不到資料。');
  }
  if (resourceMatch && ['POST','PUT','DELETE'].includes(req.method)) {
    if (!requireAdmin(req, res)) return;
    return readBody(req).then(body => {
      const resource = resourceMatch[1]; const state = readState(); const items = resourceItems(state, resource); const key = resourceMatch[2] ? decodeURIComponent(resourceMatch[2]) : null;
      if (req.method === 'POST') { items.push(body.data || body); }
      if (req.method === 'PUT') { const index = items.findIndex(item => resourceKey(resource, item) === key); if (index < 0) return error(res, 404, '找不到要修改的資料。'); items[index] = body.data || body; }
      if (req.method === 'DELETE') {
        if (resource === 'categories') for (const item of state.cases) item.categories = (item.categories || []).filter(name => name !== key);
        if (resource === 'parts' && state.cases.some(item => (item.parts || []).some(part => part.sku === key))) return error(res, 409, '此零件仍被案件使用，無法刪除。');
        if (resource === 'groups' && key === '待確認') return error(res, 409, '「待確認」是系統保留分類族群，無法刪除。');
        if (resource === 'groups') for (const category of state.categories.filter(item => item.group === key)) category.group = '待確認';
        if (resource === 'staff' && state.cases.some(item => item.owner === key)) return error(res, 409, '此人員仍被歷史案件使用，請改用停用。');
        const index = items.findIndex(item => resourceKey(resource, item) === key); if (index < 0) return error(res, 404, '找不到要刪除的資料。'); items.splice(index, 1);
      }
      return send(res, 200, { data: replaceState(state) });
    }).catch(e => error(res, 400, e.message));
  }
  const exportMatch = pathname.match(/^\/api\/export\/(customers|faults|responsibility)$/);
  if (exportMatch && req.method === 'GET') {
    if (!requireRole(req,res,'admin','sales','service')) return;
    const allCases = readState().cases;
    const rawIds = parsed.searchParams.get('ids');
    const selectedIds = rawIds === null ? null : new Set(rawIds.split(',').filter(Boolean));
    if (selectedIds && (!selectedIds.size || [...selectedIds].some(id => !allCases.some(item => item.id === id)))) return error(res,400,'請選擇有效的案件。');
    const selected = selectedIds ? allCases.filter(item => selectedIds.has(item.id)) : allCases;
    let headers, rows, filename;
    if (exportMatch[1] === 'customers') {
      filename = '售服客戶資料.xlsx'; headers = ['客戶名稱','Email','地址'];
      const distinct = new Map();
      for (const item of selected) distinct.set(`${item.customer}\u0000${item.email}\u0000${item.address}`, [item.customer,item.email,item.address]);
      rows = [...distinct.values()];
    } else if (exportMatch[1] === 'faults') {
      filename = '售服故障資料.xlsx'; headers = ['案號','客戶','問題類別','零件料號','零件名稱','維護方法'];
      rows = selected.flatMap(item => (item.parts.length ? item.parts : [{}]).map(part => [item.id,item.customer,item.categories.join('、'),part.sku || '',part.name || '',part.method || '']));
    } else {
      filename = '售服責任歸屬.xlsx'; headers = ['案號','客戶','責任部門','責任原因'];
      rows = selected.flatMap(item => (item.responsibility.length ? item.responsibility : [{ department: '', reasons: [] }]).flatMap(entry => (entry.reasons.length ? entry.reasons : ['']).map(reason => [item.id,item.customer,entry.department,reason])));
    }
    const payload = xlsx(headers,rows);
    res.writeHead(200,{ 'Content-Type':'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 'Content-Disposition':`attachment; filename*=UTF-8''${encodeURIComponent(filename)}`, 'Content-Length':payload.length, 'Cache-Control':'no-store' });
    return res.end(payload);
  }
  if (req.method === 'GET' && pathname === '/api/export/ai-knowledge') {
    if (!requireSystemAdmin(req,res)) return;
    const payload = Buffer.from(aiKnowledgeMarkdown(),'utf8');
    const filename = `售服AI知識庫-${new Date().toISOString().slice(0,10)}.md`;
    res.writeHead(200,{ 'Content-Type':'text/markdown; charset=utf-8', 'Content-Disposition':`attachment; filename*=UTF-8''${encodeURIComponent(filename)}`, 'Content-Length':payload.length, 'Cache-Control':'no-store' });
    return res.end(payload);
  }
  if (req.method === 'GET' && pathname === '/api/backup') { if (!requireAdmin(req, res)) return; const file = makeDatabaseBackup('manual'); return send(res, 200, backupPayload(), { 'Content-Disposition': `attachment; filename="service-desk-backup-${new Date().toISOString().slice(0,10)}.json"`, 'X-Database-Backup': path.basename(file) }); }
  if (req.method === 'POST' && pathname === '/api/restore') { if (!requireAdmin(req, res)) return; return readBody(req).then(body => { const payload = body?.format === 'service-desk-backup' ? body : body?.data; if (payload?.format !== 'service-desk-backup' || payload?.version !== 1 || !payload.data) throw new Error('這不是有效的售服系統備份檔。'); makeDatabaseBackup('manual'); return send(res, 200, { data: replaceState(payload.data) }); }).catch(e => error(res, 400, e.message)); }
  if (pathname.startsWith('/api/')) return error(res, 404, '找不到 API。');
  if (req.method !== 'GET' && req.method !== 'HEAD') return error(res, 405, '不支援的 HTTP 方法。');
  const filePath = pathname === '/' ? path.join(ROOT, 'dist', 'index.html') : path.resolve(ROOT, `.${pathname}`);
  if (!filePath.startsWith(path.join(ROOT, 'dist')) || !fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) return error(res, 404, '找不到頁面。');
  const contentType = filePath.endsWith('.html') ? 'text/html; charset=utf-8' : 'application/octet-stream';
  const stat = fs.statSync(filePath); res.writeHead(200, { 'Content-Type': contentType, 'Content-Length': stat.size, 'Cache-Control': 'no-store' }); if (req.method === 'HEAD') return res.end(); fs.createReadStream(filePath).pipe(res);
}

const server = http.createServer((req, res) => { try { route(req, res); } catch (e) { console.error(e); error(res, 500, '伺服器發生未預期錯誤。'); } });
if (require.main === module) {
  const checkBackup = () => { try { if (runScheduledBackup()) console.log('已完成本機時間 22:00 的 SQLite 備份（含漏做補備份）。'); } catch (error) { console.error('每日 SQLite 備份失敗：', error.message); } };
  checkBackup();
  const dailyBackupTimer = setInterval(checkBackup, BACKUP_CHECK_MS);
  let shuttingDown = false;
  const shutdown = () => {
    if (shuttingDown) return;
    shuttingDown = true;
    clearInterval(dailyBackupTimer);
    const closeDatabase = () => { try { db.close(); } finally { process.exit(0); } };
    if (server.listening) server.close(closeDatabase);
    else closeDatabase();
  };
  server.listen(PORT, HOST, () => console.log(`售服系統已啟動：http://${HOST}:${PORT}`));
  if (process.argv.includes('--host-control')) {
    const readline = require('node:readline');
    const control = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
    const report = value => process.stdout.write(`HOST_CONTROL ${JSON.stringify(value)}\n`);
    control.on('line', command => {
      if (command === 'backup') {
        try { report({ type: 'backup', ok: true, file: path.basename(makeDatabaseBackup('manual')) }); }
        catch (error) { report({ type: 'backup', ok: false, error: error.message }); }
      } else if (command === 'shutdown') {
        report({ type: 'shutdown', ok: true });
        control.close();
        shutdown();
      }
    });
    control.on('close', () => { if (!shuttingDown) shutdown(); });
  }
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}
module.exports = { db, server, route, readState, replaceState, normalizeState, scheduledBackupDate, runScheduledBackup, sendLineNotification, validLineWebhookSignature };
