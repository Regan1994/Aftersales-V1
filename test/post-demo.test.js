const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const { EventEmitter } = require('node:events');

const testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'service-desk-workflow-'));
process.env.SERVICE_DESK_ADMIN_PASSWORD = 'admin-test-password';
process.env.SERVICE_DESK_SALES_PASSWORD = 'sales-test-password';
process.env.SERVICE_DESK_SERVICE_PASSWORD = 'service-test-password';
process.env.SERVICE_DESK_DATA_DIR = testDir;
process.env.SERVICE_DESK_BACKUP_DIR = path.join(testDir, 'backups');
process.env.SERVICE_DESK_ATTACHMENTS_DIR = path.join(testDir, 'attachments');
process.env.SERVICE_DESK_CLIENT_ATTACHMENT_ROOT = '\\\\DESKTOP-SERVER\\售服附件';
const app = require('../server');

async function api(method, url, body, cookie = '', extraHeaders = {}) {
  return new Promise((resolve, reject) => {
    const req = new EventEmitter();
    req.method = method;
    req.url = url;
    req.headers = { cookie, ...(body === undefined ? {} : { 'content-type':Buffer.isBuffer(body) ? 'application/octet-stream' : 'application/json' }), ...extraHeaders };
    req.socket = { remoteAddress:'test-client' };
    const headers = {};
    const res = {
      writeHead(status, values) { this.status = status; Object.assign(headers, values); },
      setHeader(name, value) { headers[name] = value; },
      end(payload) {
        const buffer = Buffer.isBuffer(payload) ? payload : Buffer.from(String(payload || ''));
        let data;
        try { data = JSON.parse(buffer.toString('utf8')); } catch { data = buffer; }
        resolve({ status:this.status, data, headers: { get(name) { return headers[name] || headers[Object.keys(headers).find(key => key.toLowerCase() === name.toLowerCase())]; } } });
      }
    };
    try {
      app.route(req,res);
      if (body !== undefined) process.nextTick(() => { req.emit('data',Buffer.isBuffer(body) ? body : Buffer.from(JSON.stringify(body))); req.emit('end'); });
    } catch (error) { reject(error); }
  });
}
async function login(role, password) {
  const response = await api('POST','/api/login',{ role, password });
  assert.equal(response.status,200);
  return response.headers.get('set-cookie').split(';')[0];
}
function zipEntries(buffer) {
  const entries = new Map();
  let offset = 0;
  while (buffer.readUInt32LE(offset) === 0x04034b50) {
    const size = buffer.readUInt32LE(offset + 18);
    const nameLength = buffer.readUInt16LE(offset + 26);
    const extraLength = buffer.readUInt16LE(offset + 28);
    const start = offset + 30 + nameLength + extraLength;
    const name = buffer.subarray(offset + 30, offset + 30 + nameLength).toString('utf8');
    entries.set(name,zlib.inflateRawSync(buffer.subarray(start,start + size)).toString('utf8'));
    offset = start + size;
  }
  return entries;
}

test.after(async () => {
  app.db.close();
  fs.rmSync(testDir,{ recursive:true,force:true });
});

test('shared case permissions, business administration, simplified workflow, exports, and scheduled backup', async () => {
  const admin = await login('admin','admin-test-password');
  const sales = await login('sales','sales-test-password');
  const service = await login('service','service-test-password');
  assert.equal((await api('GET','/api/admin-profile',undefined,admin)).data.data.name,'管理者');
  const renamedAdmin = await api('PUT','/api/admin-profile',{ name:'系統主管' },admin);
  assert.equal(renamedAdmin.status,200);
  assert.equal(renamedAdmin.data.data.name,'系統主管');
  const initial = await api('GET','/api/state');
  const master = { ...initial.data.data,
    staff: [{ name:'王業務',role:'sales',salesScope:'foreign',active:true },{ name:'李售服',role:'service',active:true }],
    categories: [{ name:'異音',group:'待確認',pending:false }],
    responsibilityDepartments: [{ name:'品保',active:true },{ name:'製造',active:true }],
    responsibilityReasons: [{ department:'品保',name:'檢驗不足',active:true },{ department:'製造',name:'裝配疏失',active:true }]
  };
  assert.equal((await api('PUT','/api/state',{ ...master,revision:initial.data.revision },admin)).status,200);
  assert.equal((await api('PUT','/api/staff/%E7%8E%8B%E6%A5%AD%E5%8B%99/password',{ password:'12345678' },admin)).status,200);
  assert.equal((await api('PUT','/api/staff/%E6%9D%8E%E5%94%AE%E6%9C%8D/password',{ password:'87654321' },admin)).status,200);
  assert.equal((await api('PUT','/api/staff/%E7%8E%8B%E6%A5%AD%E5%8B%99/password',{ password:'short' },admin)).status,400);
  const names = await api('GET','/api/login-names');
  assert.equal(names.data.data[0].name,'系統主管');
  assert.ok(names.data.data.some(person=>person.name==='王業務' && person.role==='sales' && person.salesScope==='foreign'));
  assert.deepEqual(names.data.data.slice(1).map(person=>person.name),['王業務','李售服']);
  const namedLogin = await api('POST','/api/login',{ name:'王業務',password:'12345678' });
  assert.equal(namedLogin.status,200);
  assert.equal(namedLogin.data.name,'王業務');
  const personalSales = namedLogin.headers.get('set-cookie').split(';')[0];
  const namedServiceLogin = await api('POST','/api/login',{ name:'李售服',password:'87654321' });
  assert.equal(namedServiceLogin.status,200);
  const personalService = namedServiceLogin.headers.get('set-cookie').split(';')[0];
  assert.equal((await api('PUT','/api/state',master,sales)).status,200);
  assert.equal((await api('PUT','/api/state',{ ...master,revision:initial.data.revision },admin)).status,409);

  const item = { id:'SV-20261021-001',customer:'甲客戶',machine:'MX-1',contact:'聯絡人',email:'customer@example.com',shippingFactory:'TJR',address:'台北',owner:'王業務',description:'運轉時異音',reportDate:'2026-10-21',categories:['異音'] };
  assert.equal((await api('POST','/api/cases',{ ...item,shippingFactory:'' },personalSales)).status,400);
  assert.equal((await api('POST','/api/cases',{ ...item,shippingFactory:'OTHER' },personalSales)).status,400);
  const created = await api('POST','/api/cases',{ ...item,owner:'李售服' },personalSales);
  assert.equal(created.status,201);
  assert.equal(created.data.data.owner,'王業務');
  assert.equal(created.data.data.assignedTo,'王業務');
  assert.equal(created.data.data.shippingFactory,'TJR');
  const serviceCreated = await api('POST','/api/cases',{ ...item,id:'SV-20261021-002',owner:'王業務' },personalService);
  assert.equal(serviceCreated.status,201);
  assert.equal(serviceCreated.data.data.owner,'李售服');
  assert.equal(serviceCreated.data.data.assignedTo,'李售服');
  const adminCreated = await api('POST','/api/cases',{ ...item,id:'SV-20261021-003',owner:'王業務',categories:[] },admin);
  assert.equal(adminCreated.status,201);
  assert.equal(adminCreated.data.data.owner,'系統主管');
  assert.equal(adminCreated.data.data.assignedTo,'系統主管');
  assert.equal(created.data.data.pendingAction,'service');
  assert.equal((await api('PUT',`/api/cases/${item.id}/edit`,{ ...item,description:'不應修改他人案件' },sales)).status,403);
  assert.equal((await api('POST','/api/cases',{ ...item,categories:['私自新增類別'] },sales)).status,400);
  assert.equal((await api('GET',`/api/cases/${item.id}`,undefined,sales)).data.data.status,'processing');
  assert.equal((await api('GET',`/api/cases/${item.id}`,undefined,service)).data.data.status,'processing');
  assert.equal((await api('GET',`/api/cases/${item.id}`,undefined,sales)).data.data.currentHandler,'service');
  assert.equal((await api('POST',`/api/cases/${item.id}/transition`,{ action:'return_to_business' },service)).status,200);
  assert.equal((await api('GET',`/api/cases/${item.id}`)).data.data.status,'processing');
  assert.equal((await api('GET',`/api/cases/${item.id}`)).data.data.pendingAction,'sales');
  const stateAfterCreate = (await api('GET','/api/state')).data.data;
  assert.deepEqual(stateAfterCreate.customers,[{ name:'甲客戶',contact:'聯絡人',phone:'',email:'customer@example.com',address:'台北' }]);
  assert.deepEqual(stateAfterCreate.machines,[{ name:'MX-1',note:'' }]);
  const attachmentUrl = `/api/cases/${item.id}/attachments`;
  const clientFolderUrl = `${attachmentUrl}/client-folder`;
  const attachmentHeaders = { 'x-file-name':'photo.png','x-file-type':'image/png' };
  assert.equal((await api('POST',attachmentUrl,Buffer.from('image'),'',attachmentHeaders)).status,403);
  assert.equal((await api('POST',clientFolderUrl,{})).status,403);
  const clientFolder = await api('POST',clientFolderUrl,{},personalSales);
  assert.equal(clientFolder.status,200);
  assert.match(clientFolder.data.data.folderName,/^甲客戶_2026-10-21_SV-20261021-001$/);
  assert.equal(clientFolder.data.data.clientPath,`\\\\DESKTOP-SERVER\\售服附件\\${clientFolder.data.data.folderName}`);
  const serviceFolder = await api('POST',clientFolderUrl,{},service);
  assert.equal(serviceFolder.status,200);
  const otherSalesFolder = await api('POST',clientFolderUrl,{},sales);
  assert.equal(otherSalesFolder.status,200);
  const uploaded = await api('POST',attachmentUrl,Buffer.from('image'),service,attachmentHeaders);
  assert.equal(uploaded.status,201);
  assert.equal(uploaded.data.data.uploadedBy,'service');
  assert.equal((await api('DELETE',`${attachmentUrl}/${uploaded.data.data.id}`,{},personalSales)).status,200);
  assert.equal((await api('POST','/api/customers',{ name:'業務可新增' },sales)).status,200);
  assert.equal((await api('POST','/api/machines',{ name:'不應新增' },service)).status,403);
  assert.equal((await api('POST','/api/categories',{ name:'業務可新增',group:'待確認',pending:false },sales)).status,200);
  assert.equal((await api('POST','/api/parts',{ sku:'P-1',name:'不應新增' },service)).status,403);
  assert.equal((await api('POST','/api/staff',{ name:'業務可新增',role:'sales',active:true },sales)).status,200);
  assert.equal((await api('GET','/api/backup',undefined,sales)).status,200);
  assert.equal((await api('POST','/api/restore',{},service)).status,403);
  assert.equal((await api('PUT',`/api/cases/${item.id}/edit`,{ ...item,description:'修正後異音',handling:'初步檢查',status:'processing',currentHandler:'service',parts:[{ sku:'P-1',name:'軸承',method:'檢查',quantity:1 }] },personalSales)).status,200);
  assert.equal((await api('GET',`/api/cases/${item.id}`)).data.data.status,'processing');
  assert.equal((await api('GET',`/api/cases/${item.id}`)).data.data.currentHandler,'service');
  assert.equal((await api('GET',`/api/cases/${item.id}`)).data.data.pendingAction,'sales');
  assert.equal((await api('PUT',`/api/cases/${item.id}/edit`,{ ...item,expectedUpdated:'舊版次' },service)).status,409);
  const serviceView = (await api('GET',`/api/cases/${item.id}`,undefined,service)).data.data;
  const serviceCustomerEdit = await api('PUT',`/api/cases/${item.id}/edit`,{ ...serviceView, customer:'不應修改的客戶', contact:'不應修改的聯絡人', expectedUpdated:serviceView.updated },service);
  assert.equal(serviceCustomerEdit.status,403);
  assert.equal((await api('GET',`/api/cases/${item.id}`,undefined,service)).data.data.customer,serviceView.customer);
  const serviceOrderEdit = await api('PUT',`/api/cases/${item.id}/edit`,{ ...serviceView, orderNumber:'不應修改的訂單號碼', expectedUpdated:serviceView.updated },service);
  assert.equal(serviceOrderEdit.status,403);
  assert.equal((await api('GET',`/api/cases/${item.id}`,undefined,service)).data.data.orderNumber,serviceView.orderNumber);
  assert.equal((await api('PUT',`/api/cases/${item.id}/parts`,{ parts:[{ sku:'P-1',name:'軸承',method:'更換',quantity:2 }] },service)).status,200);
  assert.equal((await api('GET',`/api/cases/${item.id}`)).data.data.parts[0].quantity,2);

  const inquiry = await api('POST',`/api/cases/${item.id}/inquiries`,{ asker:'王業務',question:'檢討德川精度檢驗表',answer:'' },personalSales);
  assert.equal(inquiry.status,201);
  assert.equal(inquiry.data.data.createdByRole,'sales');
  const guestMessage = await api('POST',`/api/cases/${item.id}/messages`,{ content:'訪客不應能留言',authorName:'偽造姓名',authorRole:'admin' });
  assert.equal(guestMessage.status,403);
  const message = await api('POST',`/api/cases/${item.id}/messages`,{ content:'請協助確認現場照片。',authorName:'偽造姓名',authorRole:'admin' },personalSales);
  assert.equal(message.status,201);
  assert.equal(message.data.data.authorName,'王業務');
  assert.equal(message.data.data.authorRole,'sales');
  assert.match(message.data.data.createdAt,/^\d{4}-\d{2}-\d{2}T/);
  const editedMessage = await api('PUT',`/api/cases/${item.id}/messages/${message.data.data.id}`,{ content:'請協助確認現場照片，謝謝。',authorName:'偽造姓名',authorRole:'admin' },personalSales);
  assert.equal(editedMessage.status,200);
  assert.equal(editedMessage.data.data.content,'請協助確認現場照片，謝謝。');
  assert.equal(editedMessage.data.data.authorName,'王業務');
  assert.equal((await api('PUT',`/api/cases/${item.id}/messages/${message.data.data.id}`,{ content:'不應修改別人的留言' },service)).status,403);
  const linkedPicture = await api('POST',`${attachmentUrl}?messageId=${message.data.data.id}`,Buffer.from('linked-image'),personalSales,attachmentHeaders);
  assert.equal(linkedPicture.status,201);
  assert.equal(linkedPicture.data.data.messageId,message.data.data.id);
  const linkedVideo = await api('POST',`${attachmentUrl}?messageId=${message.data.data.id}`,Buffer.from('linked-video'),personalSales,{ 'x-file-name':'clip.mp4','x-file-type':'video/mp4' });
  assert.equal(linkedVideo.status,201);
  assert.equal(linkedVideo.data.data.messageId,message.data.data.id);
  for (const [fileName,mimeType] of [
    ['report.pdf','application/pdf'],
    ['notes.docx','application/vnd.openxmlformats-officedocument.wordprocessingml.document'],
    ['results.xlsx','application/vnd.openxmlformats-officedocument.spreadsheetml.sheet']
  ]) {
    const documentFile = await api('POST',`${attachmentUrl}?messageId=${message.data.data.id}`,Buffer.from('document'),personalSales,{ 'x-file-name':fileName,'x-file-type':mimeType });
    assert.equal(documentFile.status,201);
    assert.equal(documentFile.data.data.originalName,fileName);
    assert.equal((await api('DELETE',`${attachmentUrl}/${documentFile.data.data.id}`,{},personalSales)).status,200);
  }
  assert.equal((await api('POST',`${attachmentUrl}?messageId=${message.data.data.id}`,Buffer.from('program'),personalSales,{ 'x-file-name':'program.exe','x-file-type':'application/octet-stream' })).status,400);
  assert.equal((await api('POST',`${attachmentUrl}?messageId=${message.data.data.id}`,Buffer.from('other-user-image'),service,attachmentHeaders)).status,403);
  assert.equal((await api('DELETE',`${attachmentUrl}/${linkedPicture.data.data.id}`,{},service)).status,403);
  const otherSalesMessage = await api('POST',`/api/cases/${item.id}/messages`,{ content:'其他業務補充現場照片。' },sales);
  assert.equal(otherSalesMessage.status,201);
  assert.equal(otherSalesMessage.data.data.authorName,'業務');
  const otherSalesPicture = await api('POST',`${attachmentUrl}?messageId=${otherSalesMessage.data.data.id}`,Buffer.from('other-sales-image'),sales,attachmentHeaders);
  assert.equal(otherSalesPicture.status,201);
  assert.equal(otherSalesPicture.data.data.messageId,otherSalesMessage.data.data.id);
  const messageList = await api('GET',`/api/cases/${item.id}/messages`);
  assert.equal(messageList.status,200);
  assert.deepEqual(messageList.data.data.map(entry=>entry.content),['請協助確認現場照片，謝謝。','其他業務補充現場照片。']);
  const messagesWithPictures = (await api('GET',`/api/cases/${item.id}`,undefined,service)).data.data.messages;
  assert.deepEqual(messagesWithPictures.map(entry=>entry.authorName),['王業務','業務']);
  assert.equal(messagesWithPictures[0].attachments.length,2);
  assert.equal(messagesWithPictures[0].attachments[0].originalName,'photo.png');
  assert.equal(messagesWithPictures[0].attachments[1].originalName,'clip.mp4');
  assert.equal(messagesWithPictures[1].attachments.length,1);
  const allAttachments = (await api('GET',attachmentUrl)).data.data;
  assert.equal(allAttachments.length,3);
  assert.equal(allAttachments.filter(attachment => attachment.messageId===message.data.data.id).length,2);
  assert.equal((await api('DELETE',`${attachmentUrl}/${linkedVideo.data.data.id}`,{},personalSales)).status,200);
  assert.equal((await api('GET',`/api/cases/${item.id}`,undefined,service)).data.data.messages[0].attachments.length,1);
  assert.equal((await api('DELETE',`${attachmentUrl}/${otherSalesPicture.data.data.id}`,{},sales)).status,200);
  assert.equal((await api('GET',attachmentUrl)).data.data.length,1);
  assert.equal((await api('PUT',`/api/cases/${item.id}/inquiries/${inquiry.data.data.id}`,{ asker:'王業務',respondent:'李售服',question:'檢討德川精度檢驗表',answer:'已檢查' },service)).status,200);
  const extraInquiry = await api('POST',`/api/cases/${item.id}/inquiries`,{ asker:'李售服',question:'內部確認' },service);
  assert.equal(extraInquiry.status,201);
  assert.equal((await api('DELETE',`/api/cases/${item.id}/inquiries/${extraInquiry.data.data.id}`,{},personalSales)).status,200);
  assert.equal((await api('POST',`/api/cases/${item.id}/transition`,{ action:'submit' },service)).status,200);
  assert.equal((await api('GET',`/api/cases/${item.id}`)).data.data.status,'processing');
  assert.equal((await api('GET',`/api/cases/${item.id}`)).data.data.pendingAction,'service');
  assert.equal((await api('PUT',`/api/cases/${item.id}/edit`,{ ...item,description:'修正後異音',handling:'更換軸承',status:'waiting',parts:[{ sku:'P-1',name:'軸承',method:'更換',quantity:1 }] },personalSales)).status,200);
  assert.equal((await api('POST',`/api/cases/${item.id}/transition`,{ action:'return_to_business' },personalSales)).status,200);
  assert.equal((await api('GET',`/api/cases/${item.id}`)).data.data.pendingAction,'sales');
  assert.equal((await api('PUT',`/api/cases/${item.id}/edit`,{ ...item,description:'再次修正',handling:'更換軸承',parts:[] },service)).status,200);
  assert.equal((await api('POST',`/api/cases/${item.id}/transition`,{ action:'submit' },personalSales)).status,200);
  assert.equal((await api('POST',`/api/cases/${item.id}/transition`,{ action:'send_for_confirmation' },personalSales)).status,200);
  assert.equal((await api('PUT',`/api/cases/${item.id}/categories`,{ categories:['異音'] },personalSales)).status,409);
  assert.equal((await api('PUT',`/api/cases/${item.id}/responsibility`,[{ department:'品保',reasons:['檢驗不足'] }],personalSales)).status,409);
  assert.equal((await api('POST',`/api/cases/${item.id}/transition`,{ action:'return_to_service',reason:'請再確認零件' },service)).status,200);
  assert.equal((await api('GET',`/api/cases/${item.id}`)).data.data.pendingAction,'service');
  assert.equal((await api('PUT',`/api/cases/${item.id}/edit`,{ ...item,description:'再次修正',serviceDate:'2026-10-22',handling:'確認零件',status:'processing',parts:[] },personalSales)).status,200);
  assert.equal((await api('POST',`/api/cases/${item.id}/transition`,{ action:'send_for_confirmation' },service)).status,200);
  assert.equal((await api('POST',`/api/cases/${item.id}/transition`,{ action:'close' },service)).status,403);
  assert.equal((await api('POST',`/api/cases/${item.id}/transition`,{ action:'close' },personalSales)).status,400);
  assert.equal((await api('POST',`/api/cases/${item.id}/transition`,{ action:'close',handling:'已完成',categories:['不存在'] },personalSales)).status,400);
  assert.equal((await api('POST',`/api/cases/${item.id}/transition`,{ action:'close',handling:'已完成',responsibility:[{department:'品保',reasons:['不存在']}] },personalSales)).status,400);
  assert.equal((await api('GET',`/api/cases/${item.id}`)).data.data.status,'processing');
  const closed = await api('POST',`/api/cases/${item.id}/transition`,{ action:'close',handling:'已完成現場確認與零件更換。',categories:['異音'],responsibility:[{department:'品保',reasons:['檢驗不足']}] },personalSales);
  assert.equal(closed.status,200);
  assert.deepEqual(closed.data.data.categories,['異音']);
  assert.deepEqual(closed.data.data.responsibility,[{department:'品保',reasons:['檢驗不足']}]);
  const optionalClose = await api('POST','/api/cases/SV-20261021-003/transition',{action:'close',handling:'管理者完成處理。'},admin);
  assert.equal(optionalClose.status,200);
  assert.deepEqual(optionalClose.data.data.categories,[]);
  assert.deepEqual(optionalClose.data.data.responsibility,[]);
  assert.equal((await api('PUT',`/api/cases/${item.id}/categories`,{ categories:['異音','業務可新增'] },service)).status,200);
  assert.equal((await api('PUT',`/api/cases/${item.id}/responsibility`,[{ department:'品保',reasons:['不存在'] }],personalSales)).status,400);
  assert.equal((await api('PUT',`/api/cases/${item.id}/responsibility`,[{ department:'品保',reasons:['檢驗不足'] },{ department:'製造',reasons:['裝配疏失'] }],service)).status,200);
  const responsibilityAnalysis = await api('GET','/api/analysis/responsibility?keyword=%E6%AA%A2%E9%A9%97&detailDepartment=%E5%93%81%E4%BF%9D&page=1&pageSize=25');
  assert.equal(responsibilityAnalysis.status,200);
  assert.deepEqual(responsibilityAnalysis.data.data.departments,[{ name:'品保',count:1,reasons:[{ name:'檢驗不足',count:1 }] }]);
  assert.equal(responsibilityAnalysis.data.data.caseCount,1);
  assert.equal(responsibilityAnalysis.data.data.detail.total,1);
  assert.equal(responsibilityAnalysis.data.data.detail.items[0].id,item.id);
  assert.equal((await api('PUT',`/api/cases/${item.id}/responsibility`,Array.from({length:6},()=>({ department:'品保',reasons:['檢驗不足'] })),service)).status,400);
  const beforeDisable = await api('GET','/api/state');
  const disabled = { ...beforeDisable.data.data, responsibilityReasons:beforeDisable.data.data.responsibilityReasons.map(reason=>reason.name==='檢驗不足'?{ ...reason,active:false }:reason) };
  assert.equal((await api('PUT','/api/state',{ ...disabled,revision:beforeDisable.data.revision },admin)).status,200);
  assert.equal((await api('PUT',`/api/cases/${item.id}/responsibility`,[{ department:'品保',reasons:['檢驗不足'] },{ department:'製造',reasons:['裝配疏失'] }],personalSales)).status,200);
  assert.equal((await api('PUT',`/api/cases/${item.id}/inquiries/${inquiry.data.data.id}`,{ asker:'王業務',respondent:'李售服',question:'檢討德川精度檢驗表',answer:'完成' },personalSales)).status,200);
  const saved = await api('GET',`/api/cases/${item.id}`);
  assert.equal(saved.data.data.description,'再次修正');
  assert.equal(saved.data.data.handling,'已完成現場確認與零件更換。');
  assert.equal(saved.data.data.returnReason,'請再確認零件');
  assert.equal(saved.data.data.status,'closed');
  assert.equal(saved.data.data.currentHandler,'sales');
  assert.equal(saved.data.data.pendingAction,'none');
  assert.deepEqual(saved.data.data.categories,['業務可新增','異音']);
  assert.equal(saved.data.data.responsibility.length,2);

  for (const kind of ['customers','faults','responsibility']) {
    const response = await api('GET',`/api/export/${kind}?ids=${item.id}`,undefined,sales);
    assert.equal(response.status,200);
    assert.match(response.headers.get('content-type'),/spreadsheetml/);
    assert.equal(response.data.subarray(0,2).toString(),'PK');
    assert.equal(response.data.readUInt16LE(6),0x0800);
    const endOfCentralDirectory = response.data.length - 22;
    const centralDirectoryOffset = response.data.readUInt32LE(endOfCentralDirectory + 16);
    assert.equal(response.data.readUInt32LE(centralDirectoryOffset),0x02014b50);
    assert.equal(response.data.readUInt16LE(centralDirectoryOffset + 8),0x0800);
    const sheet = zipEntries(response.data).get('xl/worksheets/sheet1.xml');
    assert.ok(sheet);
    if (kind==='customers') assert.match(sheet,/customer@example.com/);
    if (kind==='faults') assert.match(sheet,/異音/);
    if (kind==='responsibility') assert.match(sheet,/檢驗不足/);
  }
  assert.equal((await api('GET','/api/export/customers?ids=missing',undefined,sales)).status,400);
  assert.equal((await api('GET','/api/export/customers',undefined)).status,403);
  assert.equal((await api('GET','/api/export/ai-knowledge',undefined,sales)).status,403);
  const aiKnowledge = await api('GET','/api/export/ai-knowledge',undefined,admin);
  assert.equal(aiKnowledge.status,200);
  assert.match(aiKnowledge.headers.get('content-type'),/text\/markdown/);
  assert.match(aiKnowledge.data.toString('utf8'),/再次修正/);
  assert.match(aiKnowledge.data.toString('utf8'),/已完成現場確認與零件更換/);
  assert.doesNotMatch(aiKnowledge.data.toString('utf8'),/甲客戶|customer@example\.com/);
  assert.equal((await api('DELETE',`/api/cases/${item.id}`,{},admin)).status,200);

  const previousToken = process.env.SERVICE_DESK_LINE_CHANNEL_ACCESS_TOKEN;
  const previousTarget = process.env.SERVICE_DESK_LINE_NOTIFICATION_TARGET_ID;
  const previousFetch = global.fetch;
  process.env.SERVICE_DESK_LINE_CHANNEL_ACCESS_TOKEN = 'line-test-token';
  process.env.SERVICE_DESK_LINE_NOTIFICATION_TARGET_ID = 'Uline-test-target';
  let lineRequest;
  global.fetch = async (url, options) => { lineRequest = { url, options }; return { ok:true, status:200 }; };
  try {
    assert.deepEqual(await app.sendLineNotification({ id:item.id,customer:item.customer },{ authorRole:'service',authorName:'李售服',content:'已完成現場確認。' }),{ sent:true });
    assert.equal(lineRequest.url,'https://api.line.me/v2/bot/message/push');
    assert.equal(lineRequest.options.headers.Authorization,'Bearer line-test-token');
    assert.deepEqual(JSON.parse(lineRequest.options.body),{ to:'Uline-test-target',messages:[{ type:'text',text:'💬「售服」已回覆案件💬\n案件：SV-20261021-001\n請查看系統。' }] });
    assert.deepEqual(await app.sendLineNotification({ id:item.id,customer:item.customer },{ type:'case-created',authorRole:'sales' }),{ sent:true });
    assert.deepEqual(JSON.parse(lineRequest.options.body),{ to:'Uline-test-target',messages:[{ type:'text',text:'🔔「業務」已建立案件🔔\n案件：SV-20261021-001\n請查看系統。' }] });
    const lineCreatedCase = await api('POST','/api/cases',{ ...item,id:'SV-20261021-998',description:'LINE 新建案件通知測試' },personalSales);
    assert.equal(lineCreatedCase.status,201);
    assert.deepEqual(JSON.parse(lineRequest.options.body),{ to:'Uline-test-target',messages:[{ type:'text',text:'🔔「業務」已建立案件🔔\n案件：SV-20261021-998\n請查看系統。' }] });
    const lineComment = await api('POST','/api/cases/SV-20261021-998/messages',{ content:'不應自動傳送 LINE 通知。' },personalSales);
    assert.equal(lineComment.status,201);
    assert.deepEqual(JSON.parse(lineRequest.options.body),{ to:'Uline-test-target',messages:[{ type:'text',text:'🔔「業務」已建立案件🔔\n案件：SV-20261021-998\n請查看系統。' }] });
    assert.equal((await api('POST','/api/cases/SV-20261021-998/notify',{},personalSales)).status,202);
    assert.deepEqual(JSON.parse(lineRequest.options.body),{ to:'Uline-test-target',messages:[{ type:'text',text:'💬「業務」有留言💬\n案件：SV-20261021-998\n請查看系統。' }] });
    const adminState = await api('GET','/api/state');
    const adminCreatedCase = await api('PUT','/api/state',{ ...adminState.data.data,cases:[...adminState.data.data.cases,{ ...item,id:'SV-20261021-997',description:'管理者 LINE 新建案件通知測試' }],revision:adminState.data.revision },admin);
    assert.equal(adminCreatedCase.status,200);
    assert.deepEqual(JSON.parse(lineRequest.options.body),{ to:'Uline-test-target',messages:[{ type:'text',text:'🔔「管理者」已建立案件🔔\n案件：SV-20261021-997\n請查看系統。' }] });
  } finally {
    global.fetch = previousFetch;
    if (previousToken === undefined) delete process.env.SERVICE_DESK_LINE_CHANNEL_ACCESS_TOKEN; else process.env.SERVICE_DESK_LINE_CHANNEL_ACCESS_TOKEN = previousToken;
    if (previousTarget === undefined) delete process.env.SERVICE_DESK_LINE_NOTIFICATION_TARGET_ID; else process.env.SERVICE_DESK_LINE_NOTIFICATION_TARGET_ID = previousTarget;
  }

  const previousSecret = process.env.SERVICE_DESK_LINE_CHANNEL_SECRET;
  const previousCaptureFile = process.env.SERVICE_DESK_LINE_WEBHOOK_TARGET_FILE;
  const webhookCaptureFile = path.join(testDir, 'line-webhook-target-id.txt');
  process.env.SERVICE_DESK_LINE_CHANNEL_SECRET = 'line-webhook-test-secret';
  process.env.SERVICE_DESK_LINE_WEBHOOK_TARGET_FILE = webhookCaptureFile;
  delete process.env.SERVICE_DESK_LINE_NOTIFICATION_TARGET_ID;
  const webhookPayload = JSON.stringify({ events:[{ type:'join', source:{ type:'group', groupId:'Cline-test-group' } }] });
  const webhookSignature = crypto.createHmac('sha256', process.env.SERVICE_DESK_LINE_CHANNEL_SECRET).update(webhookPayload).digest('base64');
  try {
    assert.equal((await api('POST','/line/webhook',JSON.parse(webhookPayload),'',{ 'x-line-signature':'invalid' })).status,401);
    const webhookResponse = await api('POST','/line/webhook',JSON.parse(webhookPayload),'',{ 'x-line-signature':webhookSignature });
    assert.equal(webhookResponse.status,200);
    assert.deepEqual(webhookResponse.data,{ ok:true });
    assert.equal(fs.readFileSync(webhookCaptureFile,'utf8').trim(),'Cline-test-group');
    assert.equal(process.env.SERVICE_DESK_LINE_NOTIFICATION_TARGET_ID,'Cline-test-group');
  } finally {
    if (previousSecret === undefined) delete process.env.SERVICE_DESK_LINE_CHANNEL_SECRET; else process.env.SERVICE_DESK_LINE_CHANNEL_SECRET = previousSecret;
    if (previousCaptureFile === undefined) delete process.env.SERVICE_DESK_LINE_WEBHOOK_TARGET_FILE; else process.env.SERVICE_DESK_LINE_WEBHOOK_TARGET_FILE = previousCaptureFile;
    if (previousTarget === undefined) delete process.env.SERVICE_DESK_LINE_NOTIFICATION_TARGET_ID; else process.env.SERVICE_DESK_LINE_NOTIFICATION_TARGET_ID = previousTarget;
  }

  assert.equal(app.scheduledBackupDate(new Date(2026,9,21,21,0)),'2026-10-20');
  assert.equal(app.scheduledBackupDate(new Date(2026,9,21,22,0)),'2026-10-21');
  assert.equal(app.runScheduledBackup(new Date(2026,9,21,21,0)),true);
  assert.equal(app.runScheduledBackup(new Date(2026,9,21,21,1)),false);
  assert.equal(app.runScheduledBackup(new Date(2026,9,21,22,0)),true);
  assert.equal(fs.readdirSync(path.join(testDir,'backups')).filter(name=>name.endsWith('.sqlite')).length,3);
});
