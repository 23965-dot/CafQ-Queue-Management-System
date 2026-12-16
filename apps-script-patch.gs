/**
 * CafQ: แพตช์สำหรับ Google Apps Script (Code.gs)
 * ------------------------------------------------------------
 * วิธีใช้ (ไม่ต้องเขียนสคริปต์เดิมใหม่ทั้งหมด):
 *  1) วางฟังก์ชันในไฟล์นี้ต่อท้าย Code.gs เดิม
 *  2) ใน getOrders และ getBoard ให้เรียก   orders = filterOrdersForToday_(orders);
 *     ก่อน return (ทั้งสอง action ใช้ฟังก์ชันเดียวกัน จำนวนจึงตรงกันทั้งสองหน้า)
 *  3) ตอนสร้างอ็อบเจ็กต์ออเดอร์จากแถวชีต ใส่  updatedAt: toMillis_(row[COL_STATUS_UPDATED - 1])
 *  4) ใน action update และ cancel หลังเขียนสถานะ/สาเหตุแล้ว ให้เรียก  stampStatus_(sheet, rowNumber);
 *  5) ใน action update ให้อนุญาตการเปลี่ยน  รอดำเนินการ -> กำลังทำ -> เสร็จสิ้น  โดยตรง
 *     (ไม่ต้องผ่าน "รับออเดอร์แล้ว" อีกต่อไป) และ cancel ได้เฉพาะ รอดำเนินการ / กำลังทำ
 *  6) Deploy > Manage deployments > แก้ deployment เดิม > Version: New version > Deploy
 *     (ถ้าไม่ทำขั้นนี้ URL /exec จะยังรันโค้ดเก่า)
 *
 * ปรับเลขคอลัมน์ให้ตรงกับชีตของคุณ (นับ A = 1)
 */

var TZ = 'Asia/Bangkok';          // (GMT+07:00) Bangkok
var COL_STATUS_UPDATED = 12;      // คอลัมน์ L: เวลาเปลี่ยนสถานะ
var COL_CREATED = 1;              // คอลัมน์ A (สมมติ): เวลาที่สั่ง ใช้สำรองเมื่อ L ว่าง

var ST = { PENDING: 'รอดำเนินการ', ACCEPTED: 'รับออเดอร์แล้ว', COOKING: 'กำลังทำ', DONE: 'เสร็จสิ้น', CANCELLED: 'ยกเลิก' };

/** แปลงค่าในเซลล์ (Date / ตัวเลข ms / ข้อความ) เป็น epoch ms ถ้าแปลงไม่ได้คืน 0 */
function toMillis_(v) {
  if (v instanceof Date) return isNaN(v.getTime()) ? 0 : v.getTime();
  if (typeof v === 'number') return v > 0 ? v : 0;
  if (v === '' || v == null) return 0;
  var t = Date.parse(String(v).replace(' ', 'T') + (/[zZ]|[+-]\d\d:?\d\d$/.test(String(v)) ? '' : '+07:00'));
  return isNaN(t) ? 0 : t;
}

/** วันที่แบบ yyyy-MM-dd ตามเวลากรุงเทพฯ */
function dayKey_(ms) { return Utilities.formatDate(new Date(ms), TZ, 'yyyy-MM-dd'); }

/**
 * เก็บเฉพาะออเดอร์ที่ควรแสดง:
 *  - รอดำเนินการ / กำลังทำ / รับออเดอร์แล้ว   แสดงเสมอ (งานที่ยังค้าง)
 *  - เสร็จสิ้น / ยกเลิก                       แสดงเฉพาะที่เปลี่ยนสถานะ "วันนี้" (ตามเวลากรุงเทพฯ)
 * ถ้าคอลัมน์ L ว่าง จะใช้ createdAt แทน และถ้าไม่มีทั้งคู่ จะซ่อนออเดอร์ที่จบแล้ว
 */
function filterOrdersForToday_(orders) {
  var today = dayKey_(Date.now());
  return orders.filter(function (o) {
    if (o.status !== ST.DONE && o.status !== ST.CANCELLED) return true;
    var ms = o.updatedAt || o.createdAt || 0;
    return ms > 0 && dayKey_(ms) === today;
  });
}

/** บันทึกเวลาเปลี่ยนสถานะลงคอลัมน์ L เป็นค่า Date จริง (ไม่ใช่ข้อความ) */
function stampStatus_(sheet, rowNumber) {
  sheet.getRange(rowNumber, COL_STATUS_UPDATED)
       .setValue(new Date())
       .setNumberFormat('yyyy-mm-dd hh:mm:ss');
  SpreadsheetApp.flush();
}

/** รันครั้งเดียวด้วยมือ: ตั้งเขตเวลาของชีตให้เป็น (GMT+07:00) Bangkok */
function setupTimezoneOnce() {
  SpreadsheetApp.getActiveSpreadsheet().setSpreadsheetTimeZone(TZ);
  Logger.log('Spreadsheet TZ = ' + SpreadsheetApp.getActiveSpreadsheet().getSpreadsheetTimeZone());
}
/* และในหน้า Project Settings ของ Apps Script ให้ตั้ง Time zone เป็น (GMT+07:00) Bangkok
   (หรือใน appsscript.json:  "timeZone": "Asia/Bangkok") */
