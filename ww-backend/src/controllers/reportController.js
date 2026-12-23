const pool = require('../config/db');
const ReportModel = require('../models/reportModel');
// const puppeteer = require('puppeteer'); // หรือใช้ library ทำ PDF ที่ระบบคุณมีอยู่แล้ว
// const { default: puppeteer } = await import('puppeteer');
const ExcelJS = require('exceljs'); // <- ต้องมีบรรทัดนี้
const fs = require('fs');      
const path = require('path');  

// ─────────────────────────────────────────────────────────────
// 💡 ระบบ PDF กลาง: Browser ตัวเดียว + คิวจำกัดงานพร้อมกัน + ปิดแท็บเสมอ
// ─────────────────────────────────────────────────────────────

// escape ข้อความก่อนฝังลง HTML (กัน HTML injection จาก req.query)
const esc = (v) =>
  String(v ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');

// cache ฟอนต์ไว้ในหน่วยความจำ (ไม่อ่านไฟล์ + encode ใหม่ทุก request)
const fontCache = new Map();
const readFontCached = (fontPath) => {
  if (!fontCache.has(fontPath)) {
    fontCache.set(fontPath, fs.readFileSync(fontPath).toString('base64'));
  }
  return fontCache.get(fontPath);
};

let browserPromise = null;

const launchBrowser = async () => {
  const puppeteer = (await import('puppeteer')).default;

  const args = ['--disable-dev-shm-usage']; // กัน /dev/shm เต็มใน Docker/Linux
  if (process.platform !== 'win32') args.push('--disable-gpu');

  // ⚠️ เปิดเฉพาะเมื่อจำเป็นจริง ๆ (เช่น Docker ที่ยังแก้ user namespace ไม่ได้)
  // ตั้งค่า PUPPETEER_NO_SANDBOX=true ใน .env ของเครื่องนั้นเท่านั้น
  const noSandbox = process.env.PUPPETEER_NO_SANDBOX === 'true';
  if (noSandbox) args.push('--no-sandbox', '--disable-setuid-sandbox');

  console.log(`🚀 Starting new Chrome browser instance... (sandbox: ${noSandbox ? 'OFF' : 'ON'})`);

  const browser = await puppeteer.launch({
    executablePath: process.env.PUPPETEER_EXECUTABLE_PATH || undefined,
    headless: true, // ถ้าใช้ Puppeteer v22+ เปลี่ยนเป็น true ได้
    args,
  });

  // ถ้า Chrome แครช/ถูกปิด ให้เคลียร์ เพื่อให้ request ถัดไปเปิดใหม่
  browser.on('disconnected', () => {
    console.warn('⚠️ Browser disconnected');
    browserPromise = null;
  });

  return browser;
};

const getBrowser = async () => {
  if (browserPromise) {
    try {
      const browser = await browserPromise;
      const isConnected =
        typeof browser.isConnected === 'function' ? browser.isConnected() : browser.connected;
      if (isConnected) return browser;
    } catch (_) {
      // launch ครั้งก่อนล้มเหลว → ลองใหม่ด้านล่าง
    }
    browserPromise = null;
  }

  // กำหนด promise แบบ synchronous เพื่อให้ request ที่เข้ามาพร้อมกันใช้ instance เดียวกัน
  browserPromise = launchBrowser();
  try {
    return await browserPromise;
  } catch (error) {
    console.error('❌ Browser Launch Error:', error);
    browserPromise = null;
    throw error;
  }
};

// คิวจำกัดจำนวนงาน PDF พร้อมกัน (ปรับได้ด้วย PDF_CONCURRENCY ใน .env)
const PDF_CONCURRENCY = Number(process.env.PDF_CONCURRENCY) || 2;
let pdfActive = 0;
const pdfWaiters = [];
const acquirePdfSlot = () =>
  new Promise((resolve) => {
    if (pdfActive < PDF_CONCURRENCY) {
      pdfActive++;
      resolve();
    } else {
      pdfWaiters.push(resolve);
    }
  });
const releasePdfSlot = () => {
  const next = pdfWaiters.shift();
  if (next) next(); // ส่งต่อ slot ให้คิวถัดไป (pdfActive คงเดิม)
  else pdfActive--;
};

// ดึงชื่อผู้ออกรายงานและวัน-เวลาที่ออกรายงาน (เวลาประเทศไทย)
const getReportMeta = async (req) => {
  let issuer = req?.user?.username || 'ระบบ';
  if (req?.user?.id) {
    try {
      const { rows } = await pool.query(
        'SELECT fullname, username FROM public.users WHERE id = $1',
        [req.user.id]
      );
      if (rows[0]) {
        issuer = rows[0].fullname || rows[0].username || issuer;
      }
    } catch (err) {
      console.warn('⚠️ ไม่สามารถดึงชื่อผู้ออกรายงาน:', err.message);
    }
  }

  const printedAt = new Intl.DateTimeFormat('th-TH', {
    timeZone: 'Asia/Bangkok',
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  }).format(new Date());

  return { issuer, printedAt };
};

// Footer สำหรับ PDF แสดงทุกหน้า (ผู้ออกรายงาน + วันเวลา + เลขหน้า)
const buildPdfFooterTemplate = ({ issuer, printedAt }) => `
  <div style="width:100%; font-family: Tahoma, 'TH Sarabun New', sans-serif; font-size:9px; color:#555555; padding:3px 10mm 0 10mm; display:flex; justify-content:space-between; align-items:center; border-top:0.5px solid #cccccc; -webkit-print-color-adjust:exact;">
    <span>ออกรายงานโดย: ${esc(issuer)} &nbsp;|&nbsp; วันที่พิมพ์: ${esc(printedAt)} น.</span>
    <span>หน้า <span class="pageNumber"></span> / <span class="totalPages"></span></span>
  </div>
`;

// เพิ่มข้อมูลผู้ออกรายงานและวันเวลาท้ายชีต Excel + ตั้งค่า Print Footer ทุกหน้า
const appendExcelReportMeta = (worksheet, { issuer, printedAt }) => {
  worksheet.eachRow((row) => {
    row.eachCell({ includeEmpty: false }, (cell) => {
      cell.font = {
        ...(cell.font || {}),
        name: 'TH Sarabun New',
        size: cell.font?.size || 14,
      };
    });
  });

  worksheet.addRow([]);
  const metaRow = worksheet.addRow([`ออกรายงานโดย: ${issuer}   |   วันที่พิมพ์: ${printedAt} น.`]);
  metaRow.eachCell((cell) => {
    cell.font = { name: 'TH Sarabun New', size: 14, italic: true, color: { argb: 'FF555555' } };
  });
  worksheet.headerFooter.oddFooter = `&Lออกรายงานโดย: ${issuer} | วันที่พิมพ์: ${printedAt} น.&Rหน้า &P / &N`;
};

// แปลง HTML → PDF Buffer (ปลอดภัย: ปิด JS, บล็อก request ภายนอก, ปิดแท็บเสมอ)
const renderPdf = async (html, pdfOptions = {}, reqOrMeta = null) => {
  await acquirePdfSlot();
  let page;
  try {
    const finalPdfOptions = { ...pdfOptions };
    if (reqOrMeta) {
      const meta = reqOrMeta.issuer ? reqOrMeta : await getReportMeta(reqOrMeta);
      finalPdfOptions.displayHeaderFooter = true;
      finalPdfOptions.headerTemplate = finalPdfOptions.headerTemplate || '<div></div>';
      finalPdfOptions.footerTemplate = finalPdfOptions.footerTemplate || buildPdfFooterTemplate(meta);
      const currentMargin = finalPdfOptions.margin || {};
      finalPdfOptions.margin = {
        top: currentMargin.top || '10mm',
        left: currentMargin.left || '10mm',
        right: currentMargin.right || '10mm',
        bottom: (!currentMargin.bottom || currentMargin.bottom === '10mm') ? '15mm' : currentMargin.bottom,
      };
    }

    const browser = await getBrowser();
    page = await browser.newPage();

    // รายงานเป็น HTML ล้วน ไม่ต้องรัน script
    await page.setJavaScriptEnabled(false);

    // อนุญาตเฉพาะ data: (ฟอนต์ base64) — ทุกอย่างอื่นถูกบล็อก (กัน SSRF / โหลดของภายนอกค้าง)
    await page.setRequestInterception(true);
    page.on('request', (req) => {
      const url = req.url();
      if (url.startsWith('data:') || url === 'about:blank') return req.continue();
      return req.abort();
    });

    // HTML ไม่มี resource ภายนอก จึงไม่ต้องรอ networkidle0
    await page.setContent(html, { waitUntil: 'load', timeout: 60000 });

    const pdf = await page.pdf({ ...finalPdfOptions, timeout: 120000 });
    return Buffer.from(pdf); // Puppeteer v22+ คืน Uint8Array → แปลงเป็น Buffer ให้ res.send ใช้ได้
  } finally {
    if (page) await page.close().catch(() => {});
    releasePdfSlot();
  }
};

// 💡 1. ปรับฟังก์ชัน Helper ให้รับ parameter 'grade' เข้ามาและตั้งเงื่อนไข
// ประกาศฟังก์ชันแบบ Async รับค่า วันเริ่มต้น, วันสิ้นสุด, รหัสสาขา และ เกรดไม้ (ถ้าไม่ส่งมาจะใช้ 'AB' เป็นค่าปริยาย)
const fetchWoodTypeAbData = async (start_date, end_date, branch_id, grade = 'AB') => {
  
  // กำหนดเงื่อนไขตั้งต้นสำหรับเกรดใน SQL (ถ้าไม่เข้าเงื่อนไขอะไรเลย จะบังคับดึง AB)
  let gradeCondition = "mws.grade = 'AB'";
  // กำหนดตัวแปรที่ใช้เตรียมส่งเข้าไปใน SQL (ป้องกัน SQL Injection) ตามลำดับ $1, $2, $3
  const params = [start_date, end_date, branch_id];

  // ตรวจสอบเงื่อนไขเกรด: ถ้าส่งเกรดมาและไม่ใช่ 'ALL'
  if (grade && grade !== 'ALL') {
    // ให้ใช้ค่าเกรดที่ส่งมา ผูกเป็นตัวแปร $4
    gradeCondition = "mws.grade = $4";
    // นำค่าเกรดดัน (push) เข้าไปในอาร์เรย์ params ให้ตรงกับตำแหน่ง $4
    params.push(grade);
  } 
  // ถ้าส่งคำว่า 'ALL' มา (แปลว่าต้องการดูทุกเกรดรวมกัน)
  else if (grade === 'ALL') {
    // เปลี่ยนเงื่อนไขเป็นการดึงข้อมูลทั้งหมด 4 เกรดหลักออกมา
    gradeCondition = "mws.grade IN ('AB', 'C', 'P', 'PP')";
  }

  // --- เริ่มสร้างคำสั่ง SQL ---
  const query = `
    /* ใช้ CTE (Common Table Expression) ชื่อ BaseData ในการเตรียมข้อมูลดิบขั้นแรก */
    WITH BaseData AS (
        SELECT 
            -- เลือกคอลัมน์ชื่อชุดเลื่อย
            tsw.saw_name, 
            -- เลือกคอลัมน์ความหนา
            mws.thick, 
            -- เลือกคอลัมน์ความยาว
            mws.length, 
            -- ตัดเอารหัสไม้เฉพาะ 7 ตัวท้าย (ตัด 2 ตัวหน้าทิ้ง)
            RIGHT(mws.wood_code, 7) AS wood_code,
            
            -- คำนวณฝั่ง "ไม้ปกติ" (is_special = false)
            -- หาผลรวมปริมาตรเฉพาะไม้ปกติ ถ้าใช่ให้ใช้ค่า volumn มาบวกกัน ถ้าไม่ใช่ให้บวก 0
            SUM(CASE WHEN mws.is_special = false THEN tsw.volumn ELSE 0 END) AS ab_volumn,
            -- หาผลรวมจำนวนเงินเฉพาะไม้ปกติ
            SUM(CASE WHEN mws.is_special = false THEN tsw.net_price ELSE 0 END) AS ab_amount,
            
            -- คำนวณฝั่ง "ไม้พิเศษ" (is_special = true)
            -- หาผลรวมปริมาตรเฉพาะไม้พิเศษ
            SUM(CASE WHEN mws.is_special = true THEN tsw.volumn ELSE 0 END) AS spc_volumn,
            -- หาผลรวมจำนวนเงินเฉพาะไม้พิเศษ
            SUM(CASE WHEN mws.is_special = true THEN tsw.net_price ELSE 0 END) AS spc_amount
            
        -- ข้อมูลตารางหลัก (การเลื่อยไม้)
        FROM transaction_saw_woods tsw
        -- เชื่อมตารางขนาดไม้ด้วย id (เก่า) และรหัสสาขา
        JOIN master_wood_sizes mws 
          on mws.old_id = tsw.wood_size_id 
          and tsw.branch_id = mws.branch_id
          
        -- กรองข้อมูล
        -- ใส่เงื่อนไขเกรดที่เราสร้างไว้ข้างบน (อาจเป็น AB หรือ IN ('AB','C',...))
        WHERE ${gradeCondition}
          -- เลือกช่วงวันที่ผลิต ($1, $2)
          AND DATE(tsw.produce_date) BETWEEN $1 AND $2
          -- เลือกรหัสสาขา ($3)
          AND tsw.branch_id = $3
          
        -- จับกลุ่มข้อมูลเพื่อทำการ Sum เข้าด้วยกันตามชุดเลื่อย, ความหนา, ความยาว, และรหัสไม้
        GROUP BY tsw.saw_name, mws.thick, mws.length, RIGHT(mws.wood_code, 7)
    )
    
    /* ขั้นตอนที่ 2: นำตารางจำลอง BaseData มาประมวลผลต่อ (หาเปอร์เซ็นต์และราคาเฉลี่ย) ด้วย Window Function */
    SELECT 
        saw_name, thick, length, wood_code,
        ab_volumn, ab_amount,
        
        -- หาราคาเฉลี่ย (จำนวนเงิน / ปริมาตร) ของไม้ปกติ ถ้าปริมาตรเป็น 0 ให้กัน error คืนค่า 0
        CASE WHEN ab_volumn > 0 THEN ab_amount / ab_volumn ELSE 0 END AS ab_avg_price,
        
        -- หาเปอร์เซ็นต์ (ไม้ปกติ): (ปริมาตรบรรทัดนี้ / ปริมาตรรวมทั้งหมดในชุดเลื่อย+หนา+ยาวกลุ่มนี้) * 100
        -- SUM(...) OVER (...) คือ Window function ใช้หาผลรวมโดยไม่ต้อง GROUP BY ลดแถว
        CASE WHEN SUM(ab_volumn) OVER (PARTITION BY saw_name, thick, length) > 0 
             THEN (ab_volumn / SUM(ab_volumn) OVER (PARTITION BY saw_name, thick, length)) * 100 
             ELSE 0 END AS ab_percent_qty,
             
        spc_volumn, spc_amount,
        
        -- หาราคาเฉลี่ย (จำนวนเงิน / ปริมาตร) ของไม้พิเศษ
        CASE WHEN spc_volumn > 0 THEN spc_amount / spc_volumn ELSE 0 END AS spc_avg_price,
        
        -- หาเปอร์เซ็นต์ (ไม้พิเศษ) ใช้หลักการเดียวกับไม้ปกติ
        CASE WHEN SUM(spc_volumn) OVER (PARTITION BY saw_name, thick, length) > 0 
             THEN (spc_volumn / SUM(spc_volumn) OVER (PARTITION BY saw_name, thick, length)) * 100 
             ELSE 0 END AS spc_percent_qty
             
    FROM BaseData
    -- เรียงลำดับผลลัพธ์
    ORDER BY saw_name, thick, length, wood_code;
  `;

  // สั่งยิง SQL Query ไปยัง Database พร้อมตัวแปร และดึงแค่บรรทัดคำตอบ (rows) ออกมา
  const { rows } = await pool.query(query, params);

  // --- คำนวณ Grand Total (ยอดรวมทั้งรายงาน) ---
  // กำหนดตัวแปรสะสมยอดเริ่มต้นเป็น 0
  let gt_ab_volumn = 0, gt_ab_amount = 0, gt_spc_volumn = 0, gt_spc_amount = 0;
  
  // วนลูปทุกบรรทัดผลลัพธ์จาก Database เพื่อบวกสะสม
  rows.forEach(row => {
    gt_ab_volumn += Number(row.ab_volumn || 0); // สะสมปริมาตรปกติ
    gt_ab_amount += Number(row.ab_amount || 0); // สะสมจำนวนเงินปกติ
    gt_spc_volumn += Number(row.spc_volumn || 0); // สะสมปริมาตรพิเศษ
    gt_spc_amount += Number(row.spc_amount || 0); // สะสมจำนวนเงินพิเศษ
  });

  // หายอดรวมปริมาตรสุทธิ (ปกติ + พิเศษ)
  const gt_all_volumn = gt_ab_volumn + gt_spc_volumn;

  // สร้าง Object เก็บผลสรุป Grand Total พร้อมคำนวณ % และราคาเฉลี่ยภาพรวม
  const grandTotal = {
    ab_volumn: gt_ab_volumn,
    ab_amt: gt_ab_amount,
    spc_volumn: gt_spc_volumn,
    spc_amt: gt_spc_amount,
    // % ของไม้ปกติต่อยอดรวมสุทธิ
    pct_all_ab: gt_all_volumn > 0 ? (gt_ab_volumn / gt_all_volumn) * 100 : 0,
    // % ของไม้พิเศษต่อยอดรวมสุทธิ
    pct_all_spc: gt_all_volumn > 0 ? (gt_spc_volumn / gt_all_volumn) * 100 : 0,
    // % แยกปกติ/พิเศษ (ตั้งไว้เป็น 100% เสมอเพราะเป็นผลรวมระดับบนสุด)
    pct_sep_ab: gt_ab_volumn > 0 ? 100 : 0, 
    pct_sep_spc: gt_spc_volumn > 0 ? 100 : 0,
    // ราคาเฉลี่ยรวมไม้ปกติ
    avg_price_ab: gt_ab_volumn > 0 ? (gt_ab_amount / gt_ab_volumn) : 0,
    // ราคาเฉลี่ยรวมไม้พิเศษ
    avg_price_spc: gt_spc_volumn > 0 ? (gt_spc_amount / gt_spc_volumn) : 0,
  };

  // --- จัดกลุ่มข้อมูล (Grouping) ---
  // การใช้ reduce เพื่อแปลง Array โครงสร้างแบนๆ (Flat Table) จาก Database 
  // ให้กลายเป็นโครงสร้าง Object แบบต้นไม้ซ้อนกัน (Tree structure) ตามลำดับ: ชุดเลื่อย > หนา > ยาว
  const groupedData = rows.reduce((acc, row) => {
    // เตรียมตัวแปร (ชื่อชุดเลื่อย, ความหนา, ความยาว) ไว้ใช้เป็น Key ของกลุ่ม
    const s = row.saw_name || 'ไม่ระบุชุดเลื่อย';
    const t = row.thick;
    const l = row.length;

    // ถ้ายังไม่เคยมีกลุ่ม "ชุดเลื่อย" นี้ ให้สร้างใหม่พร้อมเตรียมยอดรวมตั้งต้น
    if (!acc[s]) acc[s] = { saw_name: s, thicks: {}, total_ab_volumn: 0, total_spc_volumn: 0 };
    // ถ้ายังไม่เคยมีกลุ่ม "ความหนา" ภายใต้ชุดเลื่อยนี้ ให้สร้างใหม่
    if (!acc[s].thicks[t]) acc[s].thicks[t] = { thick: t, lengths: {}, subTotal: { ab_volumn: 0, ab_amt: 0, spc_volumn: 0, spc_amt: 0 } };
    // ถ้ายังไม่เคยมีกลุ่ม "ความยาว" ภายใต้ความหนานี้ ให้สร้างใหม่
    if (!acc[s].thicks[t].lengths[l]) acc[s].thicks[t].lengths[l] = { length: l, items: [], subTotal: { ab_volumn: 0, ab_amt: 0, spc_volumn: 0, spc_amt: 0 } };

    // นำข้อมูลระดับล่างสุด (รายละเอียดรหัสไม้บรรทัดนี้) จับยัดใส่ Array ของกลุ่ม "ความยาว"
    acc[s].thicks[t].lengths[l].items.push({
      wood_code: row.wood_code,
      ab_volumn: Number(row.ab_volumn), ab_pct_qty: Number(row.ab_percent_qty),
      ab_price: Number(row.ab_avg_price), ab_amt: Number(row.ab_amount),
      spc_volumn: Number(row.spc_volumn), spc_pct_qty: Number(row.spc_percent_qty),
      spc_price: Number(row.spc_avg_price), spc_amt: Number(row.spc_amount)
    });

    // --- สะสมยอดรวม (SubTotal) กลับขึ้นไปยังกลุ่มชั้นบนต่างๆ ทันทีที่อ่านแต่ละบรรทัดเสร็จ ---
    // 1. สะสมยอดระดับความยาว
    acc[s].thicks[t].lengths[l].subTotal.ab_volumn += Number(row.ab_volumn);
    acc[s].thicks[t].lengths[l].subTotal.ab_amt += Number(row.ab_amount);
    acc[s].thicks[t].lengths[l].subTotal.spc_volumn += Number(row.spc_volumn);
    acc[s].thicks[t].lengths[l].subTotal.spc_amt += Number(row.spc_amount);

    // 2. สะสมยอดระดับความหนา
    acc[s].thicks[t].subTotal.ab_volumn += Number(row.ab_volumn);
    acc[s].thicks[t].subTotal.ab_amt += Number(row.ab_amount);
    acc[s].thicks[t].subTotal.spc_volumn += Number(row.spc_volumn);
    acc[s].thicks[t].subTotal.spc_amt += Number(row.spc_amount);

    // 3. สะสมยอดระดับชุดเลื่อย (เก็บเฉพาะปริมาตรเพื่อใช้คำนวณ % สัดส่วนภายหลัง)
    acc[s].total_ab_volumn += Number(row.ab_volumn);
    acc[s].total_spc_volumn += Number(row.spc_volumn);

    // ส่งคืนตัวสะสมเพื่อไปทำงานในลูปต่อไป
    return acc;
  }, {}); // เริ่มต้น reduce ด้วย Object ว่างๆ {}

  // console.log(groupedData);
  // --- ประมวลผลขั้นสุดท้าย (คำนวณ % ระดับกลุ่มย่อย และแปลง Object -> Array) ---
  // Object.values() ทำการเปลี่ยน Object ที่ใช้ชื่อ Key จัดกลุ่ม เป็น Array ที่มีแต่ Value เปล่าๆ เพื่อให้ React .map() ได้
  const finalData = Object.values(groupedData).map(sawGroup => {
    // ยอดรวมทั้งหมดของชุดเลื่อย
    sawGroup.total_all_volumn = sawGroup.total_ab_volumn + sawGroup.total_spc_volumn;
    
    // แปลงกลุ่มความหนาให้เป็น Array
    sawGroup.thicks = Object.values(sawGroup.thicks).map(thickGroup => {
      // คำนวณเปอเซ็นต์ความหนา (แบบรวมทุกประเภท)
      thickGroup.pct_thick_all_ab = sawGroup.total_all_volumn > 0 ? (thickGroup.subTotal.ab_volumn / sawGroup.total_all_volumn) * 100 : 0;
      thickGroup.pct_thick_all_spc = sawGroup.total_all_volumn > 0 ? (thickGroup.subTotal.spc_volumn / sawGroup.total_all_volumn) * 100 : 0;
      // คำนวณเปอเซ็นต์ความหนา (แบบแยกปกติกับพิเศษคิดสัดส่วนเฉพาะของตัวเอง)
      thickGroup.pct_thick_sep_ab = sawGroup.total_ab_volumn > 0 ? (thickGroup.subTotal.ab_volumn / sawGroup.total_ab_volumn) * 100 : 0;
      thickGroup.pct_thick_sep_spc = sawGroup.total_spc_volumn > 0 ? (thickGroup.subTotal.spc_volumn / sawGroup.total_spc_volumn) * 100 : 0;
      // หาราคาเฉลี่ยต่อความหนา
      thickGroup.avg_price_ab = thickGroup.subTotal.ab_volumn > 0 ? (thickGroup.subTotal.ab_amt / thickGroup.subTotal.ab_volumn) : 0;
      thickGroup.avg_price_spc = thickGroup.subTotal.spc_volumn > 0 ? (thickGroup.subTotal.spc_amt / thickGroup.subTotal.spc_volumn) : 0;

      // แปลงกลุ่มความยาวให้เป็น Array
      thickGroup.lengths = Object.values(thickGroup.lengths).map(lenGroup => {
        // หา %ยาว: สัดส่วนของ "ความยาวนี้" เทียบกับ "ความหนานั้นทั้งหมด"
        lenGroup.subTotal.ab_pct_amt = thickGroup.subTotal.ab_volumn > 0 ? (lenGroup.subTotal.ab_volumn / thickGroup.subTotal.ab_volumn) * 100 : 0;
        lenGroup.subTotal.spc_pct_amt = thickGroup.subTotal.spc_volumn > 0 ? (lenGroup.subTotal.spc_volumn / thickGroup.subTotal.spc_volumn) * 100 : 0;
        return lenGroup;
      });
      return thickGroup;
    });
    return sawGroup;
  });

  // คืนค่าชุดข้อมูลที่พร้อมใช้ และผลรวมทั้งรายงาน
  return { finalData, grandTotal };
};

// --- Helper Function สำหรับดึงข้อมูลและคำนวณ (ลดความซ้ำซ้อน) ---
const fetchProductionThickMilData = async (start_date, end_date, branch_id, grade, store_code) => {
  const rows = await ReportModel.getProductionThickMilReport({ branch_id, start_date, end_date, grade, store_code });

  let grand_total_volumn = 0;
  let grand_total_amount = 0;
  const lengthSummaryMap = {};

  rows.forEach(row => {
    const vol = Number(row.ab_volumn) || 0;
    const amt = Number(row.ab_amount) || 0;
    const len = row.length;
    
    grand_total_volumn += vol;
    grand_total_amount += amt;

    if (!lengthSummaryMap[len]) lengthSummaryMap[len] = 0;
    lengthSummaryMap[len] += vol;
  });

  const grouped = rows.reduce((acc, row) => {
    const tm = row.thick_mil;
    const l = row.length;
    const vol = Number(row.ab_volumn) || 0;
    const amt = Number(row.ab_amount) || 0;

    if (!acc[tm]) {
      acc[tm] = { thick_mil: tm, thick: row.thick, lengths: {}, total_volumn: 0, total_amount: 0 };
    }
    if (!acc[tm].lengths[l]) {
      acc[tm].lengths[l] = { length: l, items: [], sub_volumn: 0, sub_amount: 0 };
    }

    acc[tm].lengths[l].items.push({
      wood_code: row.wood_code,
      ab_volumn: vol,
      ab_amount: amt,
      avg_price: vol > 0 ? amt / vol : 0
    });

    acc[tm].lengths[l].sub_volumn += vol;
    acc[tm].lengths[l].sub_amount += amt;
    acc[tm].total_volumn += vol;
    acc[tm].total_amount += amt;

    return acc;
  }, {});

  const formattedData = Object.values(grouped).map(tmGroup => {
    const lengthsArr = Object.values(tmGroup.lengths).map(lenGroup => {
      lenGroup.items = lenGroup.items.map(item => {
          item.pct_width = lenGroup.sub_volumn > 0 ? (item.ab_volumn / lenGroup.sub_volumn) * 100 : 0;
          return item;
      });
      lenGroup.pct_length = tmGroup.total_volumn > 0 ? (lenGroup.sub_volumn / tmGroup.total_volumn) * 100 : 0;
      return lenGroup;
    });

    return {
      thick_mil: tmGroup.thick_mil,
      thick: tmGroup.thick,
      lengths: lengthsArr,
      total_volumn: tmGroup.total_volumn,
      total_amount: tmGroup.total_amount,
      pct_thick_total: grand_total_volumn > 0 ? (tmGroup.total_volumn / grand_total_volumn) * 100 : 0,
      avg_price: tmGroup.total_volumn > 0 ? tmGroup.total_amount / tmGroup.total_volumn : 0
    };
  });

  const lengthSummary = Object.keys(lengthSummaryMap).sort((a,b) => Number(a) - Number(b)).map(len => {
      const vol = lengthSummaryMap[len];
      return {
        length: len,
        volumn: vol,
        pct: grand_total_volumn > 0 ? (vol / grand_total_volumn) * 100 : 0
      };
  });

  const grandTotal = {
    total_volumn: grand_total_volumn,
    total_amount: grand_total_amount,
    avg_price: grand_total_volumn > 0 ? grand_total_amount / grand_total_volumn : 0
  };

  return { formattedData, grandTotal, lengthSummary };
};

// --- Helper Function สำหรับรายงานสรุปค่าแรงจัดเรียงไม้เปียก แยกรายคน ---
const fetchWetWoodPerfDataHelper = async (branch_id, start_date, end_date, store_code) => {
  const rows = await ReportModel.getWetWoodPerformanceReport({ branch_id, start_date, end_date, store_code });

  // 1. ตั้งค่า Expected Columns ใหม่ 
  const expectedColumns = [
    { grade: 'AB', is_special: false },
    { grade: 'AB', is_special: true },
    { grade: 'C', is_special: false },
    { grade: 'C', is_special: true },
    { grade: 'P', is_special: false }, // 💡 P รวมทั้งหมด
    { grade: 'PP', is_special: false } // 💡 PP รวมทั้งหมด
  ];

  const employeeMap = {};
  
  const grandTotal = { total_volumn: 0, total_net_wage: 0 };
  expectedColumns.forEach(col => {
    const colKey = `${col.grade}_${col.is_special ? 'spc' : 'norm'}`;
    grandTotal[colKey] = { volumn: 0, net_wage: 0 };
  });

  let rowIndex = 1;

  rows.forEach(row => {
    const empCode = row.employee_code || '-';
    const empName = row.employee_name || 'ไม่ระบุชื่อ';
    const empKey = `${empCode}_${empName}`;

    if (!employeeMap[empKey]) {
      employeeMap[empKey] = {
        row_no: rowIndex++,
        employee_code: empCode,
        employee_name: empName,
        total_volumn: 0,
        total_net_wage: 0,
        grades: {}
      };
      expectedColumns.forEach(col => {
        const colKey = `${col.grade}_${col.is_special ? 'spc' : 'norm'}`;
        employeeMap[empKey].grades[colKey] = { volumn: 0, net_wage: 0 };
      });
    }

    // 2. 💡 ลอจิกรวบยอด P และ PP
    let isSpecial = row.is_special;
    if (row.grade === 'P' || row.grade === 'PP') {
      isSpecial = false; 
    }

    const colKey = `${row.grade}_${isSpecial ? 'spc' : 'norm'}`;
    const vol = Number(row.volumn) || 0;
    const wage = Number(row.net_wage) || 0;

    if (employeeMap[empKey].grades[colKey] !== undefined) {
      employeeMap[empKey].grades[colKey].volumn += vol;
      employeeMap[empKey].grades[colKey].net_wage += wage;

      employeeMap[empKey].total_volumn += vol;
      employeeMap[empKey].total_net_wage += wage;

      grandTotal[colKey].volumn += vol;
      grandTotal[colKey].net_wage += wage;
      grandTotal.total_volumn += vol;
      grandTotal.total_net_wage += wage;
    }
  });

  return { 
    formattedData: Object.values(employeeMap), 
    grandTotal,
    expectedColumns 
  };
};

// --- Helper Function สำหรับรายงานสรุปค่าแรงจัดเรียงไม้แห้ง แยกรายคน ---
// หน้าที่หลัก: รับข้อมูลดิบ (Rows) จาก Database แล้วนำมาจัดกลุ่ม (Group By) ตาม "พนักงาน" 
// เพื่อแปลงให้เป็นข้อมูลรูปแบบตาราง (Cross-tab) พร้อมคำนวณยอดรวม (Grand Total)
const fetchDryWoodPerfDataHelper = async (branch_id, start_date, end_date, store_code) => {
  
  // 1. เรียกใช้งาน Model เพื่อ Query ดึงข้อมูลดิบจาก Database ตามเงื่อนไขที่ผู้ใช้ระบุมา
  const rows = await ReportModel.getDryWoodPerformanceReport({ branch_id, start_date, end_date, store_code });

  // 2. กำหนดโครงสร้างคอลัมน์ (เกรดไม้) ที่เราคาดหวังว่าจะนำไปโชว์ในแนวนอนบนหน้าเว็บ
  // เกรด P และ PP เราจะบังคับรวม (Merge) ไม้พิเศษเข้ากับไม้ปกติ จึงตั้งค่าเป็น false อย่างเดียว
  const expectedColumns = [
    { grade: 'AB', is_special: false }, // AB ปกติ
    { grade: 'AB', is_special: true },  // AB พิเศษ
    { grade: 'C', is_special: false },  // C ปกติ
    { grade: 'C', is_special: true },   // C พิเศษ
    { grade: 'P', is_special: false },  // P รวมทั้งหมด (ปกติ + พิเศษ)
    { grade: 'PP', is_special: false }  // PP รวมทั้งหมด (ปกติ + พิเศษ)
  ];

  // 3. สร้าง Object ว่างเพื่อเตรียมไว้สำหรับจัดกลุ่มข้อมูล โดยจะใช้รหัส+ชื่อพนักงานเป็น Key ในการแยกตะกร้า
  const employeeMap = {};
  
  // 4. สร้าง Object เพื่อเตรียมเก็บผลรวมของคอลัมน์ทั้งหมด (Grand Total) ที่จะแสดงในแถวล่างสุดของตาราง
  // ตั้งค่าเริ่มต้นของยอดรวมแนวนอน (ปริมาตรรวม, ค่าแรงรวม) เป็น 0
  const grandTotal = { total_volumn: 0, total_net_wage: 0 };
  
  // วนลูปตามคอลัมน์ที่ตั้งไว้ เพื่อสร้างช่องเก็บยอดรวมของแต่ละเกรด (คอลัมน์) ในแนวตั้ง
  expectedColumns.forEach(col => {
    // สร้าง Key คอลัมน์ให้สั้นลง เช่น 'AB_norm' (ปกติ) หรือ 'AB_spc' (พิเศษ)
    const colKey = `${col.grade}_${col.is_special ? 'spc' : 'norm'}`;
    // กำหนดค่าเริ่มต้นยอดรวมแนวตั้งให้เกรดนั้นๆ เป็น 0 ทั้งปริมาตรและค่าแรง
    grandTotal[colKey] = { volumn: 0, net_wage: 0 };
  });

  // 💡 ประกาศตัวแปรนับลำดับพนักงาน (Row Number) เริ่มต้นที่ 1
  let rowIndex = 1;

  // 5. เริ่มกระบวนการจัดกลุ่มข้อมูล: วนลูปอ่านข้อมูลดิบทีละบรรทัด (Row) ที่ได้มาจากฐานข้อมูล
  rows.forEach(row => {
    
    // ดึงรหัสพนักงาน ถ้าไม่มีข้อมูลให้แทนที่ด้วย '-'
    const empCode = row.employee_code || '-';
    // ดึงชื่อพนักงาน ถ้าไม่มีข้อมูลให้แทนที่ด้วย 'ไม่ระบุชื่อ'
    const empName = row.employee_name || 'ไม่ระบุชื่อ';
    // นำรหัสและชื่อมาต่อกันเพื่อสร้าง Key ประจำตัวพนักงาน (เช่น "001_นายเอ") ใช้สำหรับเช็คความซ้ำซ้อน
    const empKey = `${empCode}_${empName}`;

    // เช็คว่าใน employeeMap มีตะกร้าของพนักงานคนนี้หรือยัง? (เครื่องหมาย ! คือ ยังไม่มี)
    if (!employeeMap[empKey]) {
      
      // ถ้ายังไม่มี (เจอพนักงานคนนี้เป็นครั้งแรก) ให้สร้างตะกร้าข้อมูลใบใหม่ให้พนักงานคนนี้
      employeeMap[empKey] = {
        row_no: rowIndex++,      // 💡 เก็บเลขลำดับปัจจุบันลงไป แล้วบวกเพิ่ม (++) รอไว้ให้คนถัดไป
        employee_code: empCode,  // เก็บข้อมูลรหัสพนักงาน
        employee_name: empName,  // เก็บข้อมูลชื่อพนักงาน
        total_volumn: 0,         // ยอดรวมปริมาตรทั้งหมดของพนักงานคนนี้ เริ่มที่ 0
        total_net_wage: 0,       // ยอดรวมค่าแรงทั้งหมดของพนักงานคนนี้ เริ่มที่ 0
        grades: {}               // Object ว่างๆ เตรียมไว้เก็บข้อมูลที่แยกตามเกรด
      };
      
      // วนลูปสร้างช่องเก็บข้อมูลย่อย (Cell) ตามจำนวนเกรดที่เราตั้งไว้
      expectedColumns.forEach(col => {
        // สร้าง Key เช่น 'AB_norm'
        const colKey = `${col.grade}_${col.is_special ? 'spc' : 'norm'}`;
        // สร้างช่องเก็บข้อมูลปริมาตรและค่าแรงของเกรดนั้น เริ่มที่ 0
        employeeMap[empKey].grades[colKey] = { volumn: 0, net_wage: 0 };
      });
    }

    // 6. ดึงข้อมูลตัวเลขของบรรทัดปัจจุบันมาเตรียมไว้ เพื่อบวกสะสมเข้าในตะกร้า
    // สร้างตัวแปรมารับค่า is_special จากฐานข้อมูลก่อน
    let isSpecial = row.is_special;
    
    // 💡 ลอจิกสำคัญ: บังคับยุบรวม P และ PP 
    // ถ้าเกรดที่อ่านมาคือ P หรือ PP เราจะบังคับให้กลายเป็นไม้ปกติเสมอ เพื่อให้มันไหลลงไปรวมในคอลัมน์เดียวกัน
    if (row.grade === 'P' || row.grade === 'PP') {
      isSpecial = false; 
    }

    // สร้าง Key ของคอลัมน์สำหรับบรรทัดปัจจุบัน (เช่น ถ้าเป็น P ก็จะกลายเป็น 'P_norm' เสมอ)
    const colKey = `${row.grade}_${isSpecial ? 'spc' : 'norm'}`;
    // แปลงค่าปริมาตรที่มาจาก DB ให้เป็นตัวเลข ถ้าพังหรือเป็นค่าว่างให้เป็น 0 ไว้ก่อน
    const vol = Number(row.volumn) || 0;
    // แปลงค่าแรงให้เป็นตัวเลข ถ้าพังหรือเป็นค่าว่างให้เป็น 0 ไว้ก่อน
    const wage = Number(row.net_wage) || 0;

    // เช็คเพื่อความปลอดภัย: เกรดที่อ่านมา มีอยู่ในโครงสร้างตะกร้าที่เราตั้งรับไว้หรือไม่? (ป้องกันเกรดหลง)
    if (employeeMap[empKey].grades[colKey] !== undefined) {
      
      // --- การสะสมยอด 4 ระดับ ---
      
      // 6.1 บวกยอดระดับบุคคล (เฉพาะเกรดนั้นๆ)
      // บวกปริมาตรสะสมเข้าไปในช่องเกรดของพนักงานคนนี้
      employeeMap[empKey].grades[colKey].volumn += vol;
      // บวกค่าแรงสะสมเข้าไปในช่องเกรดของพนักงานคนนี้
      employeeMap[empKey].grades[colKey].net_wage += wage;

      // 6.2 บวกยอดระดับบุคคล (รวมทุกเกรดเข้าด้วยกัน แถวขวาสุด)
      // บวกปริมาตรรวมของพนักงานคนนี้ 
      employeeMap[empKey].total_volumn += vol;
      // บวกค่าแรงรวมของพนักงานคนนี้
      employeeMap[empKey].total_net_wage += wage;

      // 6.3 บวกยอดระดับ Grand Total (รวมทุกคน เฉพาะเกรดนั้นๆ แถวล่างสุด)
      // บวกปริมาตรเข้ายอดรวมคอลัมน์ของเกรดนั้นๆ ระดับบริษัท
      grandTotal[colKey].volumn += vol;
      // บวกค่าแรงเข้ายอดรวมคอลัมน์ของเกรดนั้นๆ ระดับบริษัท
      grandTotal[colKey].net_wage += wage;
      
      // 6.4 บวกยอดระดับ Grand Total สุทธิ (รวมทุกคน ทุกเกรด มุมขวาล่างสุด)
      // บวกปริมาตรเข้ายอดรวมสุทธิทั้งรายงาน
      grandTotal.total_volumn += vol;
      // บวกค่าแรงเข้ายอดรวมสุทธิทั้งรายงาน
      grandTotal.total_net_wage += wage;
    }
  });

  // 7. จัดการข้อมูลก่อนส่งคืน (Return)
  return { 
    // Object.values() จะแปลง Object ที่เราใช้เป็นตะกร้า ให้กลายเป็น Array เพื่อให้ React นำไป .map() สร้างแถวได้
    formattedData: Object.values(employeeMap), 
    grandTotal,         // ยอดรวมทั้งหมด (Grand Total)
    expectedColumns     // โครงสร้างคอลัมน์ (เอาไว้ให้ React สร้างหัวตารางและวนลูปสร้างคอลัมน์)
  };
};

const formatStoreCodeHeader = ({ store_code_start, store_code_end, store_code }) => {
  if (store_code_start && store_code_end) {
    return store_code_start === store_code_end
      ? store_code_start
      : `${store_code_start} ถึง ${store_code_end}`;
  }
  if (store_code_start) return `ตั้งแต่ ${store_code_start}`;
  if (store_code_end) return `ถึง ${store_code_end}`;
  return store_code || 'รวมทุกสโตร์';
};

const reportController = {
  getProductionCover: async (req, res) => {
    try {
      const {
        branch_id, start_date, end_date, store_code, store_code_start, store_code_end,
        transaction_type_id, log_wood_type_id, log_wood_eval_size_id, ws_customer_id, saw_time_id
      } = req.query;

      if (!branch_id || !start_date || !end_date) {
        return res.status(400).json({ success: false, message: 'ระบุพารามิเตอร์ไม่ครบถ้วน' });
      }

      const rows = await ReportModel.getProductionCoverReport({
        branch_id,
        start_date,
        end_date,
        store_code,
        store_code_start,
        store_code_end,
        transaction_type_id,
        log_wood_type_id,
        log_wood_eval_size_id,
        ws_customer_id,
        saw_time_id
      });

      // จัดกลุ่มข้อมูลตาม ประเภท (ปกติ/พิเศษ) และ เกรดไม้
      const groupedData = {};
      let branchName = '';
      
      rows.forEach(row => {
        if (!branchName) branchName = row.branch_name;
        
        const typeName = row.is_special ? 'พิเศษ' : 'ปกติ';
        const groupKey = `ไม้ ${row.grade || 'ไม่ระบุเกรด'} ${typeName}`;

        if (!groupedData[groupKey]) {
          groupedData[groupKey] = {
            groupName: groupKey,
            items: [],
            sumAmount: 0,
            sumVolumn: 0
          };
        }

        groupedData[groupKey].items.push(row);
        groupedData[groupKey].sumAmount += Number(row.total_amount);
        groupedData[groupKey].sumVolumn += Number(row.total_volumn);
      });

      res.json({
        success: true,
        data: {
          header: {
            branch_name: branchName,
            start_date,
            end_date,
            store_code: formatStoreCodeHeader({ store_code_start, store_code_end, store_code })
          },
          groups: Object.values(groupedData)
        }
      });
    } catch (error) {
      console.error('Report Error:', error);
      res.status(500).json({ success: false, message: 'เกิดข้อผิดพลาดในการดึงรายงาน' });
    }
  },
  // 💡 เพิ่มฟังก์ชันรูปแบบที่ 2 (จัดกลุ่มตามชุดเลื่อย)
  getProductionCoverFormat2: async (req, res) => {
    try {
      const {
        branch_id, start_date, end_date, store_code, store_code_start, store_code_end,
        transaction_type_id, log_wood_type_id, log_wood_eval_size_id, ws_customer_id, saw_time_id
      } = req.query;

      if (!branch_id || !start_date || !end_date) {
        return res.status(400).json({ success: false, message: 'ระบุพารามิเตอร์ไม่ครบถ้วน' });
      }

      // เรียกใช้ Model ตัวใหม่
      const rows = await ReportModel.getProductionCoverReportFormat2({
        branch_id,
        start_date,
        end_date,
        store_code,
        store_code_start,
        store_code_end,
        transaction_type_id,
        log_wood_type_id,
        log_wood_eval_size_id,
        ws_customer_id,
        saw_time_id
      });

      const groupedData = {};
      let branchName = '';
      
      rows.forEach(row => {
        if (!branchName) branchName = row.branch_name;
        
        const typeName = row.is_special ? 'พิเศษ' : 'ปกติ';
        const sawName = row.saw_name || 'ไม่ระบุชุดเลื่อย';
        const sawerName = row.sawer_name || 'ไม่ระบุชื่อคนเลื่อย';
        
        // จัดกลุ่มโดยเอา "ชุดเลื่อย" ขึ้นต้น ตามด้วยชนิดไม้
        const groupKey = `ชุดเลื่อย: ${sawName} (ไม้ ${row.grade || 'ไม่ระบุเกรด'} ${typeName}) โดย ${sawerName}`;

        if (!groupedData[groupKey]) {
          groupedData[groupKey] = {
            groupName: groupKey,
            items: [],
            sumAmount: 0,
            sumVolumn: 0
          };
        }

        groupedData[groupKey].items.push(row);
        groupedData[groupKey].sumAmount += Number(row.total_amount);
        groupedData[groupKey].sumVolumn += Number(row.total_volumn);
      });

      res.json({
        success: true,
        data: {
          header: {
            branch_name: branchName,
            start_date,
            end_date,
            store_code: formatStoreCodeHeader({ store_code_start, store_code_end, store_code })
          },
          groups: Object.values(groupedData)
        }
      });
    } catch (error) {
      console.error('Report Error:', error);
      res.status(500).json({ success: false, message: 'เกิดข้อผิดพลาดในการดึงรายงานรูปแบบที่ 2' });
    }
  },
  // ประกาศฟังก์ชันไว้ภายใน Object reportController
  getAbWoodReport: async (req, res) => {
    try {
      // 💡 2. รับตัวแปรพารามิเตอร์ที่ Frontend ส่งมาทาง Query String (เช่น ?start_date=...&branch_id=...)
      const { start_date, end_date, branch_id, grade } = req.query;
      
      // ถ้าระบุตัวแปรที่จำเป็นไม่ครบ ให้แจ้งเตือน (Bad Request) ป้องกันฐานข้อมูลพัง
      if (!branch_id || !start_date || !end_date) {
        return res.status(400).json({ success: false, message: 'Missing parameters' });
      }
      
      // นำตัวแปรทั้งหมดโยนเข้าไปให้ฟังก์ชัน Helper `fetchWoodTypeAbData` ที่อธิบายไปด้านบน ดำเนินการ
      const result = await fetchWoodTypeAbData(start_date, end_date, branch_id, grade);
      
      // เมื่อคำนวณเสร็จ ส่งผลลัพธ์กลับในรูปแบบ JSON ให้ Frontend นำไปใช้งาน
      // จะส่งกลับทั้งสถานะ (success), ข้อมูลจัดกลุ่มแล้ว (data) และยอดรวม (grandTotal)
      res.status(200).json({ 
        success: true, 
        data: result.finalData, 
        grandTotal: result.grandTotal 
      });
      
    } catch (error) {
      // หากโค้ดมีบัคหรือยิง Database ไม่สำเร็จ จะมาเข้าที่ Catch พิมพ์ Error ลง Log บน Server
      console.error(error);
      // ส่งแจ้งเตือนว่าเกิดข้อผิดพลาดให้ Frontend
      res.status(500).json({ success: false, message: 'Server Error' });
    }
  },
  
  // --- 2. ฟังก์ชัน สร้างไฟล์ Excel (Blob) ---
  exportAbWoodReportExcel: async (req, res) => {
    try {
      const { start_date, end_date, branch_id, grade} = req.query;
      
      // 💡 แก้ไข: รับค่า finalData มาใส่ในตัวแปร data และรับ grandTotal มาด้วย
      const { finalData: data, grandTotal } = await fetchWoodTypeAbData(start_date, end_date, branch_id, grade);

      const workbook = new ExcelJS.Workbook();
      const worksheet = workbook.addWorksheet('Wood Type Report');

      // กำหนดคอลัมน์ Excel
      worksheet.columns = [
        { header: 'ขนาดไม้', key: 'code1', width: 10 },
        { header: '', key: 'code2', width: 15 },
        { header: grade, key: 'ab_vol', width: 12 },
        { header: '% กว้าง', key: 'ab_pct_w', width: 10 },
        { header: '% ยาว', key: 'ab_pct_l', width: 10 },
        { header: 'ราคาเฉลี่ย', key: 'ab_price', width: 12 },
        { header: 'จำนวนเงิน', key: 'ab_amt', width: 15 },
        { header: `${grade}AB พิเศษ`, key: 'spc_vol', width: 12 },
        { header: '% กว้าง', key: 'spc_pct_w', width: 10 },
        { header: '% ยาว', key: 'spc_pct_l', width: 10 },
        { header: 'ราคาเฉลี่ย', key: 'spc_price', width: 12 },
        { header: 'จำนวนเงิน', key: 'spc_amt', width: 15 }
      ];

      // จัดรูปแบบหัวตาราง
      worksheet.getRow(1).eachCell((cell) => {
        cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF9FC5E8' } };
        cell.font = { bold: true };
        cell.alignment = { horizontal: 'center' };
      });

      // วนลูปวาดข้อมูลทีละบรรทัด 
      data.forEach((saw, sIdx) => {
        const sawRow = worksheet.addRow([saw.saw_name, `ชุดที่ ${sIdx + 1}`]);
        sawRow.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF4472C4' } };
        sawRow.font = { color: { argb: 'FFFFFFFF' }, bold: true };
        
        saw.thicks.forEach(thick => {
          const thickRow = worksheet.addRow(['ความหนา', thick.thick]);
          thickRow.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFE6F2FF' } };
          thickRow.font = { bold: true, color: { argb: 'FF000099' } };

          thick.lengths.forEach(len => {
            len.items.forEach(item => {
               worksheet.addRow([
                 item.wood_code.substring(0, 2), item.wood_code.substring(2),
                 Number(item.ab_volumn).toFixed(4), item.ab_pct_qty + '%', '', item.ab_price > 0 ? Number(item.ab_price).toFixed(2) : '', Number(item.ab_amt).toFixed(2),
                 Number(item.spc_volumn).toFixed(4), item.spc_volumn > 0 ? item.spc_pct_qty + '%' : '', '', item.spc_price > 0 ? Number(item.spc_price).toFixed(2) : '', Number(item.spc_amt).toFixed(2)
               ]);
            });
            // บรรทัด รวมยาว
            const lenRow = worksheet.addRow([`รวมยาว ${len.length}`, '', Number(len.subTotal.ab_volumn).toFixed(4), '100.00%', len.subTotal.ab_pct_amt.toFixed(2) + '%', '', Number(len.subTotal.ab_amt).toFixed(2), Number(len.subTotal.spc_volumn).toFixed(4), len.subTotal.spc_volumn > 0 ? '100.00%' : '', len.subTotal.spc_volumn > 0 ? len.subTotal.spc_pct_amt.toFixed(2) + '%' : '', '', Number(len.subTotal.spc_amt).toFixed(2)]);
            lenRow.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFFFF2CC' } };
            lenRow.font = { bold: true };
          });

          // บรรทัด รวมหนา
          const thickSubRow = worksheet.addRow(['รวมหนา', thick.thick, Number(thick.subTotal.ab_volumn).toFixed(4), '', '100.00%', '', Number(thick.subTotal.ab_amt).toFixed(2), Number(thick.subTotal.spc_volumn).toFixed(4), '', thick.subTotal.spc_volumn > 0 ? '100.00%' : '', '', Number(thick.subTotal.spc_amt).toFixed(2)]);
          thickSubRow.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFC6E0B4' } };
          thickSubRow.font = { bold: true };
          
          // 💡 บรรทัดที่เพิ่ม: % ความหนา (ชุด) รวมพิเศษ
          const pctAllRow = worksheet.addRow(['% ความหนา (ชุด) รวมพิเศษ', '', '', thick.subTotal.ab_volumn > 0 ? thick.pct_thick_all_ab.toFixed(2) + '%' : '', '', '', '', '', '', thick.subTotal.spc_volumn > 0 ? thick.pct_thick_all_spc.toFixed(2) + '%' : '', '', '']);
          pctAllRow.getCell(4).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFFFE699' } };
          pctAllRow.getCell(4).font = { bold: true, color: { argb: 'FF804000' } };
          pctAllRow.getCell(10).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFFFE699' } };
          pctAllRow.getCell(10).font = { bold: true, color: { argb: 'FF804000' } };
          
          // 💡 บรรทัดที่เพิ่ม: % ความหนา (ชุด) แยก ปกติ ,พิเศษ
          const pctSepRow = worksheet.addRow(['% ความหนา (ชุด) แยก ปกติ ,พิเศษ', '', '', thick.subTotal.ab_volumn > 0 ? thick.pct_thick_sep_ab.toFixed(2) + '%' : '', '', '', '', '', '', thick.subTotal.spc_volumn > 0 ? thick.pct_thick_sep_spc.toFixed(2) + '%' : '', '', '']);
          pctSepRow.getCell(4).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFF8CBAD' } };
          pctSepRow.getCell(4).font = { bold: true, color: { argb: 'FF804000' } };
          pctSepRow.getCell(10).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFF8CBAD' } };
          pctSepRow.getCell(10).font = { bold: true, color: { argb: 'FF804000' } };
          
          // 💡 บรรทัดที่เพิ่ม: ราคาเฉลี่ย ของความหนา
          const avgPriceRow = worksheet.addRow(['ราคาเฉลี่ย', '', '', thick.subTotal.ab_volumn > 0 ? thick.avg_price_ab.toFixed(2) : '', '', '', '', '', '', thick.subTotal.spc_volumn > 0 ? thick.avg_price_spc.toFixed(2) : '', '', '']);
          avgPriceRow.getCell(4).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFFF0000' } };
          avgPriceRow.getCell(4).font = { bold: true, color: { argb: 'FFFFFFFF' } };
          avgPriceRow.getCell(10).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFFF0000' } };
          avgPriceRow.getCell(10).font = { bold: true, color: { argb: 'FFFFFFFF' } };
        });
      });

      // 💡 วาดบรรทัดสรุปรวมทั้งหมด (Grand Total) ลงใน Excel
      if (grandTotal) {
        worksheet.addRow([]); // บรรทัดว่างคั่น
        
        const gtRow1 = worksheet.addRow(['รวมทั้งหมดทั้งรายงาน', '', Number(grandTotal.ab_volumn).toFixed(4), '', '100.00%', '', Number(grandTotal.ab_amt).toFixed(2), Number(grandTotal.spc_volumn).toFixed(4), '', grandTotal.spc_volumn > 0 ? '100.00%' : '', '', Number(grandTotal.spc_amt).toFixed(2)]);
        gtRow1.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFA9D08E' } };
        gtRow1.font = { bold: true };

        const gtRow2 = worksheet.addRow(['% รวมทั้งหมด รวมพิเศษ', '', '', grandTotal.ab_volumn > 0 ? grandTotal.pct_all_ab.toFixed(2) + '%' : '', '', '', '', '', '', grandTotal.spc_volumn > 0 ? grandTotal.pct_all_spc.toFixed(2) + '%' : '', '', '']);
        gtRow2.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFFFE699' } }; 
        gtRow2.font = { bold: true, color: { argb: 'FF804000' } };

        const gtRow3 = worksheet.addRow(['% รวมทั้งหมด แยก ปกติ ,พิเศษ', '', '', grandTotal.ab_volumn > 0 ? grandTotal.pct_sep_ab.toFixed(2) + '%' : '', '', '', '', '', '', grandTotal.spc_volumn > 0 ? grandTotal.pct_sep_spc.toFixed(2) + '%' : '', '', '']);
        gtRow3.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFF8CBAD' } };
        gtRow3.font = { bold: true, color: { argb: 'FF804000' } };

        const gtRow4 = worksheet.addRow(['ราคาเฉลี่ยรวมทั้งหมด', '', '', grandTotal.ab_volumn > 0 ? grandTotal.avg_price_ab.toFixed(2) : '', '', '', '', '', '', grandTotal.spc_volumn > 0 ? grandTotal.avg_price_spc.toFixed(2) : '', '', '']);
        gtRow4.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFFF0000' } }; 
        gtRow4.font = { bold: true, color: { argb: 'FFFFFFFF' } }; 
      }

      // ตีเส้นขอบตารางและกำหนดฟอนต์ TH Sarabun
      worksheet.eachRow({ includeEmpty: true }, function(row) {
        row.eachCell({ includeEmpty: true }, function(cell) {
          // กำหนดฟอนต์ TH Sarabun โดยคงสไตล์เดิมไว้ (เช่น ตัวหนา หรือสี)
          cell.font = {
            ...(cell.font || {}),
            name: 'TH Sarabun New',
            size: cell.font?.size || 16 
          };

          if (!cell.border) {
            cell.border = { top: {style:'thin'}, left: {style:'thin'}, bottom: {style:'thin'}, right: {style:'thin'} };
          }
        });
      });

      // ส่งกลับเป็นไฟล์ Binary (Blob)
      res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
      res.setHeader('Content-Disposition', 'attachment; filename=report.xlsx');
      appendExcelReportMeta(worksheet, await getReportMeta(req));
      await workbook.xlsx.write(res);
      res.end();

    } catch (error) {
      console.error(error);
      res.status(500).json({ success: false, message: 'Error generating Excel' });
    }
  },

  // --- 3. ฟังก์ชัน สร้างไฟล์ PDF (Blob) ---
  exportAbWoodReportPDF: async (req, res) => {
    try {
      const { start_date, end_date, branch_id, grade } = req.query;
      
      // 💡 แก้ไข: รับค่า finalData และ grandTotal
      const { finalData: data, grandTotal } = await fetchWoodTypeAbData(start_date, end_date, branch_id, grade);

      const fontPath = path.join(__dirname, '../assets/fonts/THSarabunNew.ttf');
      let fontBase64 = '';
      if (fs.existsSync(fontPath)) {
        fontBase64 = readFontCached(fontPath);
      } else {
        console.warn('⚠️ ไม่พบไฟล์ฟอนต์ที่:', fontPath);
      }

      let tableRows = '';
      data.forEach((saw, sIdx) => {
        tableRows += `<tr class="saw"><td colspan="2" class="left pl">${saw.saw_name}</td><td colspan="10" class="left pl">ชุดที่ ${sIdx + 1}</td></tr>`;

        saw.thicks.forEach(thick => {
          tableRows += `<tr class="thick"><td class="left pl text-blue">ความหนา</td><td colspan="11" class="left pl text-blue">${thick.thick}</td></tr>`;

          thick.lengths.forEach(len => {
            len.items.forEach(item => {
              tableRows += `
                <tr>
                  <td colspan="2" class="left pl"><span class="text-red bold">${item.wood_code.substring(0, 2)}</span>${item.wood_code.substring(2)}</td>
                  <td>${Number(item.ab_volumn).toFixed(4)}</td>
                  <td>${Number(item.ab_pct_qty).toFixed(2)}%</td>
                  <td class="bg-gray"></td>
                  <td>${item.ab_price > 0 ? Number(item.ab_price).toFixed(2) : ''}</td>
                  <td>${Number(item.ab_amt).toFixed(2)}</td>
                  <td>${Number(item.spc_volumn).toFixed(4)}</td>
                  <td>${item.spc_volumn > 0 ? Number(item.spc_pct_qty).toFixed(2) + '%' : ''}</td>
                  <td class="bg-gray"></td>
                  <td>${item.spc_price > 0 ? Number(item.spc_price).toFixed(2) : ''}</td>
                  <td>${Number(item.spc_amt).toFixed(2)}</td>
                </tr>
              `;
            });

            tableRows += `
              <tr class="sum-len">
                <td colspan="2" class="left pl">รวมยาว ${len.length}</td>
                <td>${len.subTotal.ab_volumn.toFixed(4)}</td>
                <td>${len.subTotal.ab_volumn > 0 ? '100.00%' : ''}</td>
                <td class="text-blue">${len.subTotal.ab_volumn > 0 ? len.subTotal.ab_pct_amt.toFixed(2) + '%' : ''}</td>
                <td class="bg-gray"></td>
                <td>${len.subTotal.ab_amt.toFixed(2)}</td>
                <td>${len.subTotal.spc_volumn.toFixed(4)}</td>
                <td>${len.subTotal.spc_volumn > 0 ? '100.00%' : ''}</td>
                <td class="text-blue">${len.subTotal.spc_volumn > 0 ? len.subTotal.spc_pct_amt.toFixed(2) + '%' : ''}</td>
                <td class="bg-gray"></td>
                <td>${len.subTotal.spc_amt.toFixed(2)}</td>
              </tr>
            `;
          });

          tableRows += `
            <tr class="sum-thick">
              <td colspan="2" class="left pl">รวมหนา <span class="text-red">${thick.thick}</span></td>
              <td class="text-green">${thick.subTotal.ab_volumn.toFixed(4)}</td>
              <td class="bg-gray"></td>
              <td>${thick.subTotal.ab_volumn > 0 ? '100.00%' : ''}</td>
              <td class="bg-gray"></td>
              <td class="text-green">${thick.subTotal.ab_amt.toFixed(2)}</td>
              <td class="text-green">${thick.subTotal.spc_volumn.toFixed(4)}</td>
              <td class="bg-gray"></td>
              <td>${thick.subTotal.spc_volumn > 0 ? '100.00%' : ''}</td>
              <td class="bg-gray"></td>
              <td class="text-green">${thick.subTotal.spc_amt.toFixed(2)}</td>
            </tr>
          `;

          tableRows += `
            <tr>
              <td colspan="2" class="left pl">% ความหนา (ชุด) รวมพิเศษ</td>
              <td class="bg-gray"></td>
              <td class="bg-yellow">${thick.subTotal.ab_volumn > 0 ? thick.pct_thick_all_ab.toFixed(2) + '%' : ''}</td>
              <td class="bg-gray" colspan="4"></td>
              <td class="bg-yellow">${thick.subTotal.spc_volumn > 0 ? thick.pct_thick_all_spc.toFixed(2) + '%' : ''}</td>
              <td class="bg-gray" colspan="3"></td>
            </tr>
            <tr>
              <td colspan="2" class="left pl">% ความหนา (ชุด) แยก ปกติ ,พิเศษ</td>
              <td class="bg-gray"></td>
              <td class="bg-orange">${thick.subTotal.ab_volumn > 0 ? thick.pct_thick_sep_ab.toFixed(2) + '%' : ''}</td>
              <td class="bg-gray" colspan="4"></td>
              <td class="bg-orange">${thick.subTotal.spc_volumn > 0 ? thick.pct_thick_sep_spc.toFixed(2) + '%' : ''}</td>
              <td class="bg-gray" colspan="3"></td>
            </tr>
            <tr>
              <td colspan="2" class="left pl border-bottom">ราคาเฉลี่ย</td>
              <td class="bg-gray"></td>
              <td class="bg-red">${thick.subTotal.ab_volumn > 0 ? thick.avg_price_ab.toFixed(2) : ''}</td>
              <td class="bg-gray" colspan="4"></td>
              <td class="bg-red">${thick.subTotal.spc_volumn > 0 ? thick.avg_price_spc.toFixed(2) : ''}</td>
              <td class="bg-gray" colspan="3"></td>
            </tr>
          `;
        });
      });

      // 💡 วาดบรรทัดสรุปรวมทั้งหมด (Grand Total) ลงใน PDF
      if (grandTotal) {
        tableRows += `
          <tr style="background-color: #a9d08e; font-weight: bold; border-top: 2px solid #555;">
            <td colspan="2" class="left pl">รวมทั้งหมดทั้งรายงาน</td>
            <td style="color: #000;">${grandTotal.ab_volumn.toFixed(4)}</td>
            <td class="bg-gray"></td>
            <td style="color: #444;">${grandTotal.ab_volumn > 0 ? '100.00%' : ''}</td>
            <td class="bg-gray"></td>
            <td style="color: #000;">${grandTotal.ab_amt.toFixed(2)}</td>
            <td style="color: #000;">${grandTotal.spc_volumn.toFixed(4)}</td>
            <td class="bg-gray"></td>
            <td style="color: #444;">${grandTotal.spc_volumn > 0 ? '100.00%' : ''}</td>
            <td class="bg-gray"></td>
            <td style="color: #000;">${grandTotal.spc_amt.toFixed(2)}</td>
          </tr>
          <tr>
            <td colspan="2" class="left pl">% รวมทั้งหมด รวมพิเศษ</td>
            <td class="bg-gray"></td>
            <td class="bg-yellow">${grandTotal.ab_volumn > 0 ? grandTotal.pct_all_ab.toFixed(2) + '%' : ''}</td>
            <td class="bg-gray" colspan="4"></td>
            <td class="bg-yellow">${grandTotal.spc_volumn > 0 ? grandTotal.pct_all_spc.toFixed(2) + '%' : ''}</td>
            <td class="bg-gray" colspan="3"></td>
          </tr>
          <tr>
            <td colspan="2" class="left pl">% รวมทั้งหมด แยก ปกติ ,พิเศษ</td>
            <td class="bg-gray"></td>
            <td class="bg-orange">${grandTotal.ab_volumn > 0 ? grandTotal.pct_sep_ab.toFixed(2) + '%' : ''}</td>
            <td class="bg-gray" colspan="4"></td>
            <td class="bg-orange">${grandTotal.spc_volumn > 0 ? grandTotal.pct_sep_spc.toFixed(2) + '%' : ''}</td>
            <td class="bg-gray" colspan="3"></td>
          </tr>
          <tr>
            <td colspan="2" class="left pl border-bottom">ราคาเฉลี่ยรวมทั้งหมด</td>
            <td class="bg-gray"></td>
            <td class="bg-red">${grandTotal.ab_volumn > 0 ? grandTotal.avg_price_ab.toFixed(2) : ''}</td>
            <td class="bg-gray" colspan="4"></td>
            <td class="bg-red">${grandTotal.spc_volumn > 0 ? grandTotal.avg_price_spc.toFixed(2) : ''}</td>
            <td class="bg-gray" colspan="3"></td>
          </tr>
        `;
      }

      const htmlContent = `
        <html>
          <head>
            <style>
              @font-face {
                font-family: 'THSarabun';
                src: url(data:font/truetype;charset=utf-8;base64,${fontBase64}) format('truetype');
                font-weight: normal;
                font-style: normal;
              }
              body { font-family: 'THSarabun', sans-serif; font-size: 13px; margin: 0; padding: 20px; }
              table { width: 100%; border-collapse: collapse; table-layout: fixed; }
              th, td { border: 1px solid #777; padding: 4px; text-align: right; }
              th { background-color: #9fc5e8; font-weight: bold; text-align: center; }
              .center { text-align: center; }
              .left { text-align: left; }
              .pl { padding-left: 10px; }
              .bold { font-weight: bold; }
              .saw { background-color: #4472c4; color: white; font-weight: bold; }
              .thick { background-color: #e6f2ff; font-weight: bold; }
              .sum-len { background-color: #fff2cc; font-weight: bold; }
              .sum-thick { background-color: #c6e0b4; font-weight: bold; border-top: 2px solid #555; }
              .text-blue { color: #000099; }
              .text-red { color: #cc0000; }
              .text-green { color: #006600; }
              .bg-gray { background-color: #f2f2f2; }
              .bg-yellow { background-color: #ffe699; font-weight: bold; color: #804000; }
              .bg-orange { background-color: #f8cbad; font-weight: bold; color: #804000; }
              .bg-red { background-color: #ff0000; font-weight: bold; color: white; }
              .border-bottom { border-bottom: 2px solid #555; }
              .title-box { text-align: center; margin-bottom: 15px; }
              h1 { font-size: 20px; margin: 0 0 5px 0; font-weight: bold; }
              h2 { font-size: 16px; margin: 0 0 5px 0; font-weight: bold; }
              p { margin: 0; font-size: 14px; color: #444; }
            </style>
          </head>
          <body>
            <div class="title-box">
              <h1>บริษัท วู้ดเวอร์ค จำกัด</h1>
              <h2>รายงานการเบิกจ่ายแยกตาม ประเภทไม้</h2>
              <p>ตั้งแต่วันที่ ${esc(start_date)} ถึงวันที่ ${esc(end_date)}</p>
            </div>
            <table>
              <thead>
                <tr>
                  <th colspan="2">ขนาดไม้</th>
                  <th>${esc(grade)}</th><th>% กว้าง</th><th>% ยาว</th><th>ราคาเฉลี่ย</th><th>จำนวนเงิน</th>
                  <th>${esc(grade)} พิเศษ</th><th>% กว้าง</th><th>% ยาว</th><th>ราคาเฉลี่ย</th><th>จำนวนเงิน</th>
                </tr>
              </thead>
              <tbody>
                ${tableRows}
              </tbody>
            </table>
          </body>
        </html>
      `;

      // 💡 โค้ดใหม่ (ใช้ Browser ตัวเดิม แต่เปิด Tab ใหม่)
      const pdfBuffer = await renderPdf(htmlContent, { 
        format: 'A4', 
        landscape: true, 
        printBackground: true,
        margin: { top: '10mm', bottom: '10mm', left: '10mm', right: '10mm' }
      }, req);

      res.setHeader('Content-Type', 'application/pdf');
      res.setHeader('Content-Disposition', 'inline; filename="report.pdf"');
      res.send(pdfBuffer);

    } catch (error) {
      console.error(error);
      res.status(500).json({ success: false, message: 'Error generating PDF' });
    }
  },

  // เพิ่มเข้าไปใน reportController
  getAveragePriceReport: async (req, res) => {
    try {
      const { branch_id, start_date, end_date, store_code } = req.query;

      if (!branch_id || !start_date || !end_date) {
        return res.status(400).json({ success: false, message: 'ระบุพารามิเตอร์ไม่ครบถ้วน' });
      }

      // เรียกข้อมูลจาก Model
      const rows = await ReportModel.getAveragePriceReport({ branch_id, start_date, end_date, store_code });

      // คำนวณ Grand Total แบบดิบ (ยอดเงินรวม / ปริมาตรรวม ของทั้งบริษัท) เพื่อความแม่นยำ
      let gt = {
        price_normal_ab: 0, vol_normal_ab: 0,
        price_special_ab: 0, vol_special_ab: 0,
        price_ab: 0, vol_ab: 0,
        
        price_normal_c: 0, vol_normal_c: 0,
        price_special_c: 0, vol_special_c: 0,
        price_c: 0, vol_c: 0,
        
        price_normal_p: 0, vol_normal_p: 0,
        price_special_p: 0, vol_special_p: 0,
        price_p: 0, vol_p: 0,
        
        price_normal_pp: 0, vol_normal_pp: 0,
        price_special_pp: 0, vol_special_pp: 0,
        price_pp: 0, vol_pp: 0,

        total_price: 0, total_volumn: 0
      };

      rows.forEach(row => {
        gt.price_normal_ab += Number(row.price_normal_ab || 0);
        gt.vol_normal_ab += Number(row.vol_normal_ab || 0);
        gt.price_special_ab += Number(row.price_special_ab || 0);
        gt.vol_special_ab += Number(row.vol_special_ab || 0);
        gt.price_ab += Number(row.price_ab || 0);
        gt.vol_ab += Number(row.vol_ab || 0);

        gt.price_normal_c += Number(row.price_normal_c || 0);
        gt.vol_normal_c += Number(row.vol_normal_c || 0);
        gt.price_special_c += Number(row.price_special_c || 0);
        gt.vol_special_c += Number(row.vol_special_c || 0);
        gt.price_c += Number(row.price_c || 0);
        gt.vol_c += Number(row.vol_c || 0);

        gt.price_normal_p += Number(row.price_normal_p || 0);
        gt.vol_normal_p += Number(row.vol_normal_p || 0);
        gt.price_special_p += Number(row.price_special_p || 0);
        gt.vol_special_p += Number(row.vol_special_p || 0);
        gt.price_p += Number(row.price_p || 0);
        gt.vol_p += Number(row.vol_p || 0);

        gt.price_normal_pp += Number(row.price_normal_pp || 0);
        gt.vol_normal_pp += Number(row.vol_normal_pp || 0);
        gt.price_special_pp += Number(row.price_special_pp || 0);
        gt.vol_special_pp += Number(row.vol_special_pp || 0);
        gt.price_pp += Number(row.price_pp || 0);
        gt.vol_pp += Number(row.vol_pp || 0);

        gt.total_price += Number(row.total_price || 0);
        gt.total_volumn += Number(row.total_volumn || 0);
      });

      // นำผลรวมที่ได้มาหารกันเพื่อให้ได้ราคาเฉลี่ยรวมที่ถูกต้อง
      const grandTotal = {
        normal_ab: gt.vol_normal_ab > 0 ? gt.price_normal_ab / gt.vol_normal_ab : 0,
        special_ab: gt.vol_special_ab > 0 ? gt.price_special_ab / gt.vol_special_ab : 0,
        avg_ab: gt.vol_ab > 0 ? gt.price_ab / gt.vol_ab : 0,

        normal_c: gt.vol_normal_c > 0 ? gt.price_normal_c / gt.vol_normal_c : 0,
        special_c: gt.vol_special_c > 0 ? gt.price_special_c / gt.vol_special_c : 0,
        avg_c: gt.vol_c > 0 ? gt.price_c / gt.vol_c : 0,

        normal_p: gt.vol_normal_p > 0 ? gt.price_normal_p / gt.vol_normal_p : 0,
        special_p: gt.vol_special_p > 0 ? gt.price_special_p / gt.vol_special_p : 0,
        avg_p: gt.vol_p > 0 ? gt.price_p / gt.vol_p : 0,

        normal_pp: gt.vol_normal_pp > 0 ? gt.price_normal_pp / gt.vol_normal_pp : 0,
        special_pp: gt.vol_special_pp > 0 ? gt.price_special_pp / gt.vol_special_pp : 0,
        avg_pp: gt.vol_pp > 0 ? gt.price_pp / gt.vol_pp : 0,

        avg_total: gt.total_volumn > 0 ? gt.total_price / gt.total_volumn : 0
      };

      res.json({
        success: true,
        data: rows,
        grandTotal
      });
    } catch (error) {
      console.error('Report Error:', error);
      res.status(500).json({ success: false, message: 'เกิดข้อผิดพลาดในการดึงรายงานสรุปราคาเฉลี่ย' });
    }
  },

  // --- 4. ฟังก์ชัน สร้างไฟล์ Excel สำหรับรายงานราคาเฉลี่ย ---
  exportAveragePriceReportExcel: async (req, res) => {
    try {
      const { branch_id, start_date, end_date, store_code } = req.query;
      
      const rows = await ReportModel.getAveragePriceReport({ branch_id, start_date, end_date, store_code });

      // คำนวณ Grand Total 
      let gt = {
        price_normal_ab: 0, vol_normal_ab: 0, price_special_ab: 0, vol_special_ab: 0, price_ab: 0, vol_ab: 0,
        price_normal_c: 0, vol_normal_c: 0, price_special_c: 0, vol_special_c: 0, price_c: 0, vol_c: 0,
        price_normal_p: 0, vol_normal_p: 0, price_special_p: 0, vol_special_p: 0, price_p: 0, vol_p: 0,
        price_normal_pp: 0, vol_normal_pp: 0, price_special_pp: 0, vol_special_pp: 0, price_pp: 0, vol_pp: 0,
        total_price: 0, total_volumn: 0
      };

      rows.forEach(row => {
        gt.price_normal_ab += Number(row.price_normal_ab || 0); gt.vol_normal_ab += Number(row.vol_normal_ab || 0);
        gt.price_special_ab += Number(row.price_special_ab || 0); gt.vol_special_ab += Number(row.vol_special_ab || 0);
        gt.price_ab += Number(row.price_ab || 0); gt.vol_ab += Number(row.vol_ab || 0);
        
        gt.price_normal_c += Number(row.price_normal_c || 0); gt.vol_normal_c += Number(row.vol_normal_c || 0);
        gt.price_special_c += Number(row.price_special_c || 0); gt.vol_special_c += Number(row.vol_special_c || 0);
        gt.price_c += Number(row.price_c || 0); gt.vol_c += Number(row.vol_c || 0);
        
        gt.price_normal_p += Number(row.price_normal_p || 0); gt.vol_normal_p += Number(row.vol_normal_p || 0);
        gt.price_special_p += Number(row.price_special_p || 0); gt.vol_special_p += Number(row.vol_special_p || 0);
        gt.price_p += Number(row.price_p || 0); gt.vol_p += Number(row.vol_p || 0);
        
        gt.price_normal_pp += Number(row.price_normal_pp || 0); gt.vol_normal_pp += Number(row.vol_normal_pp || 0);
        gt.price_special_pp += Number(row.price_special_pp || 0); gt.vol_special_pp += Number(row.vol_special_pp || 0);
        gt.price_pp += Number(row.price_pp || 0); gt.vol_pp += Number(row.vol_pp || 0);
        
        gt.total_price += Number(row.total_price || 0); gt.total_volumn += Number(row.total_volumn || 0);
      });

      const grandTotal = {
        normal_ab: gt.vol_normal_ab > 0 ? gt.price_normal_ab / gt.vol_normal_ab : 0,
        special_ab: gt.vol_special_ab > 0 ? gt.price_special_ab / gt.vol_special_ab : 0,
        avg_ab: gt.vol_ab > 0 ? gt.price_ab / gt.vol_ab : 0,
        normal_c: gt.vol_normal_c > 0 ? gt.price_normal_c / gt.vol_normal_c : 0,
        special_c: gt.vol_special_c > 0 ? gt.price_special_c / gt.vol_special_c : 0,
        avg_c: gt.vol_c > 0 ? gt.price_c / gt.vol_c : 0,
        normal_p: gt.vol_normal_p > 0 ? gt.price_normal_p / gt.vol_normal_p : 0,
        special_p: gt.vol_special_p > 0 ? gt.price_special_p / gt.vol_special_p : 0,
        avg_p: gt.vol_p > 0 ? gt.price_p / gt.vol_p : 0,
        normal_pp: gt.vol_normal_pp > 0 ? gt.price_normal_pp / gt.vol_normal_pp : 0,
        special_pp: gt.vol_special_pp > 0 ? gt.price_special_pp / gt.vol_special_pp : 0,
        avg_pp: gt.vol_pp > 0 ? gt.price_pp / gt.vol_pp : 0,
        avg_total: gt.total_volumn > 0 ? gt.total_price / gt.total_volumn : 0
      };

      const workbook = new ExcelJS.Workbook();
      const worksheet = workbook.addWorksheet('Average Price Report');

      // กำหนด Header แบบ 2 ชั้น
      worksheet.mergeCells('A1:A2');
      worksheet.getCell('A1').value = 'แผนก';
      worksheet.getCell('A1').alignment = { vertical: 'middle', horizontal: 'center' };
      worksheet.getCell('A1').fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFD9D9D9' } };
      worksheet.getCell('A1').font = { bold: true };

      worksheet.mergeCells('B1:N1');
      worksheet.getCell('B1').value = 'เฉลี่ยราคา';
      worksheet.getCell('B1').alignment = { horizontal: 'center' };
      worksheet.getCell('B1').fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFD9D9D9' } };
      worksheet.getCell('B1').font = { bold: true };

      const headers = ['AB ปกติ', 'AB พิเศษ', 'AB', 'C ปกติ', 'C พิเศษ', 'C', 'P ปกติ', 'P พิเศษ', 'P', 'PP ปกติ', 'PP พิเศษ', 'PP', 'รวม'];
      headers.forEach((header, index) => {
        const colLetter = String.fromCharCode(66 + index); // ตัวอักษรเริ่มจาก B
        const cell = worksheet.getCell(`${colLetter}2`);
        cell.value = header;
        cell.alignment = { horizontal: 'center' };
        
        // ลงสี Background
        if (['AB', 'C', 'P', 'PP'].includes(header)) {
          cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFE6F2FF' } }; 
          cell.font = { bold: true };
        } else if (header === 'รวม') {
          cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFE2EFDA' } }; 
          cell.font = { bold: true };
        } else {
          cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFF2F2F2' } };
        }
      });
      
      worksheet.getColumn('A').width = 18;
      for (let i = 2; i <= 14; i++) worksheet.getColumn(i).width = 11;

      // วนลูปข้อมูลใส่ตาราง
      rows.forEach(row => {
        const addedRow = worksheet.addRow([
          row.saw_name || 'ไม่ระบุ',
          Number(row.normal_ab) > 0 ? Number(row.normal_ab) : null,
          Number(row.special_ab) > 0 ? Number(row.special_ab) : null,
          Number(row.avg_ab) > 0 ? Number(row.avg_ab) : null,
          Number(row.normal_c) > 0 ? Number(row.normal_c) : null,
          Number(row.special_c) > 0 ? Number(row.special_c) : null,
          Number(row.avg_c) > 0 ? Number(row.avg_c) : null,
          Number(row.normal_p) > 0 ? Number(row.normal_p) : null,
          Number(row.special_p) > 0 ? Number(row.special_p) : null,
          Number(row.avg_p) > 0 ? Number(row.avg_p) : null,
          Number(row.normal_pp) > 0 ? Number(row.normal_pp) : null,
          Number(row.special_pp) > 0 ? Number(row.special_pp) : null,
          Number(row.avg_pp) > 0 ? Number(row.avg_pp) : null,
          Number(row.avg_total) > 0 ? Number(row.avg_total) : null,
        ]);
        
        // Format ตัวเลข 2 ตำแหน่ง
        for(let i=2; i<=14; i++) addedRow.getCell(i).numFmt = '#,##0.00';
        
        addedRow.getCell(4).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFE6F2FF' } }; 
        addedRow.getCell(7).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFE6F2FF' } }; 
        addedRow.getCell(10).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFE6F2FF' } }; 
        addedRow.getCell(13).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFE6F2FF' } }; 
        addedRow.getCell(14).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFE2EFDA' } }; 
        addedRow.getCell(14).font = { bold: true, color: { argb: 'FF375623' } };
      });

      // แถว Grand Total
      const gtRow = worksheet.addRow([
        'รวมทั้งหมด',
        Number(grandTotal.normal_ab) > 0 ? Number(grandTotal.normal_ab) : null,
        Number(grandTotal.special_ab) > 0 ? Number(grandTotal.special_ab) : null,
        Number(grandTotal.avg_ab) > 0 ? Number(grandTotal.avg_ab) : null,
        Number(grandTotal.normal_c) > 0 ? Number(grandTotal.normal_c) : null,
        Number(grandTotal.special_c) > 0 ? Number(grandTotal.special_c) : null,
        Number(grandTotal.avg_c) > 0 ? Number(grandTotal.avg_c) : null,
        Number(grandTotal.normal_p) > 0 ? Number(grandTotal.normal_p) : null,
        Number(grandTotal.special_p) > 0 ? Number(grandTotal.special_p) : null,
        Number(grandTotal.avg_p) > 0 ? Number(grandTotal.avg_p) : null,
        Number(grandTotal.normal_pp) > 0 ? Number(grandTotal.normal_pp) : null,
        Number(grandTotal.special_pp) > 0 ? Number(grandTotal.special_pp) : null,
        Number(grandTotal.avg_pp) > 0 ? Number(grandTotal.avg_pp) : null,
        Number(grandTotal.avg_total) > 0 ? Number(grandTotal.avg_total) : null,
      ]);
      
      gtRow.font = { bold: true };
      gtRow.getCell(1).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFA6A6A6' } };
      for(let i=2; i<=14; i++) gtRow.getCell(i).numFmt = '#,##0.00';
      gtRow.getCell(4).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFBDD7EE' } }; 
      gtRow.getCell(7).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFBDD7EE' } }; 
      gtRow.getCell(10).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFBDD7EE' } }; 
      gtRow.getCell(13).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFBDD7EE' } }; 
      gtRow.getCell(14).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFA9D08E' } }; 
      
      // ตีเส้นตาราง
      worksheet.eachRow({ includeEmpty: true }, function(row) {
        row.eachCell({ includeEmpty: true }, function(cell) {
          cell.border = { top: {style:'thin'}, left: {style:'thin'}, bottom: {style:'thin'}, right: {style:'thin'} };
        });
      });

      res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
      res.setHeader('Content-Disposition', 'attachment; filename=average_price_report.xlsx');
      appendExcelReportMeta(worksheet, await getReportMeta(req));
      await workbook.xlsx.write(res);
      res.end();

    } catch (error) {
      console.error(error);
      res.status(500).json({ success: false, message: 'Error generating Excel' });
    }
  },

  // --- 5. ฟังก์ชัน สร้างไฟล์ PDF สำหรับรายงานราคาเฉลี่ย ---
  exportAveragePriceReportPDF: async (req, res) => {
    try {
      const { branch_id, start_date, end_date, store_code, branch_name } = req.query;
      const rows = await ReportModel.getAveragePriceReport({ branch_id, start_date, end_date, store_code });

      let gt = {
        price_normal_ab: 0, vol_normal_ab: 0, price_special_ab: 0, vol_special_ab: 0, price_ab: 0, vol_ab: 0,
        price_normal_c: 0, vol_normal_c: 0, price_special_c: 0, vol_special_c: 0, price_c: 0, vol_c: 0,
        price_normal_p: 0, vol_normal_p: 0, price_special_p: 0, vol_special_p: 0, price_p: 0, vol_p: 0,
        price_normal_pp: 0, vol_normal_pp: 0, price_special_pp: 0, vol_special_pp: 0, price_pp: 0, vol_pp: 0,
        total_price: 0, total_volumn: 0
      };

      rows.forEach(row => {
        gt.price_normal_ab += Number(row.price_normal_ab || 0); gt.vol_normal_ab += Number(row.vol_normal_ab || 0);
        gt.price_special_ab += Number(row.price_special_ab || 0); gt.vol_special_ab += Number(row.vol_special_ab || 0);
        gt.price_ab += Number(row.price_ab || 0); gt.vol_ab += Number(row.vol_ab || 0);
        
        gt.price_normal_c += Number(row.price_normal_c || 0); gt.vol_normal_c += Number(row.vol_normal_c || 0);
        gt.price_special_c += Number(row.price_special_c || 0); gt.vol_special_c += Number(row.vol_special_c || 0);
        gt.price_c += Number(row.price_c || 0); gt.vol_c += Number(row.vol_c || 0);
        
        gt.price_normal_p += Number(row.price_normal_p || 0); gt.vol_normal_p += Number(row.vol_normal_p || 0);
        gt.price_special_p += Number(row.price_special_p || 0); gt.vol_special_p += Number(row.vol_special_p || 0);
        gt.price_p += Number(row.price_p || 0); gt.vol_p += Number(row.vol_p || 0);
        
        gt.price_normal_pp += Number(row.price_normal_pp || 0); gt.vol_normal_pp += Number(row.vol_normal_pp || 0);
        gt.price_special_pp += Number(row.price_special_pp || 0); gt.vol_special_pp += Number(row.vol_special_pp || 0);
        gt.price_pp += Number(row.price_pp || 0); gt.vol_pp += Number(row.vol_pp || 0);
        
        gt.total_price += Number(row.total_price || 0); gt.total_volumn += Number(row.total_volumn || 0);
      });

      const grandTotal = {
        normal_ab: gt.vol_normal_ab > 0 ? gt.price_normal_ab / gt.vol_normal_ab : 0,
        special_ab: gt.vol_special_ab > 0 ? gt.price_special_ab / gt.vol_special_ab : 0,
        avg_ab: gt.vol_ab > 0 ? gt.price_ab / gt.vol_ab : 0,
        normal_c: gt.vol_normal_c > 0 ? gt.price_normal_c / gt.vol_normal_c : 0,
        special_c: gt.vol_special_c > 0 ? gt.price_special_c / gt.vol_special_c : 0,
        avg_c: gt.vol_c > 0 ? gt.price_c / gt.vol_c : 0,
        normal_p: gt.vol_normal_p > 0 ? gt.price_normal_p / gt.vol_normal_p : 0,
        special_p: gt.vol_special_p > 0 ? gt.price_special_p / gt.vol_special_p : 0,
        avg_p: gt.vol_p > 0 ? gt.price_p / gt.vol_p : 0,
        normal_pp: gt.vol_normal_pp > 0 ? gt.price_normal_pp / gt.vol_normal_pp : 0,
        special_pp: gt.vol_special_pp > 0 ? gt.price_special_pp / gt.vol_special_pp : 0,
        avg_pp: gt.vol_pp > 0 ? gt.price_pp / gt.vol_pp : 0,
        avg_total: gt.total_volumn > 0 ? gt.total_price / gt.total_volumn : 0
      };

      const fontPath = path.join(__dirname, '../assets/fonts/THSarabunNew.ttf');
      let fontBase64 = '';
      if (fs.existsSync(fontPath)) fontBase64 = readFontCached(fontPath);

      let tableRows = '';
      rows.forEach((row) => {
        tableRows += `
          <tr>
            <td class="left pl">${row.saw_name || 'ไม่ระบุ'}</td>
            <td>${Number(row.normal_ab) > 0 ? Number(row.normal_ab).toFixed(2) : ''}</td>
            <td>${Number(row.special_ab) > 0 ? Number(row.special_ab).toFixed(2) : ''}</td>
            <td class="bg-blue-light bold">${Number(row.avg_ab) > 0 ? Number(row.avg_ab).toFixed(2) : ''}</td>
            
            <td>${Number(row.normal_c) > 0 ? Number(row.normal_c).toFixed(2) : ''}</td>
            <td>${Number(row.special_c) > 0 ? Number(row.special_c).toFixed(2) : ''}</td>
            <td class="bg-blue-light bold">${Number(row.avg_c) > 0 ? Number(row.avg_c).toFixed(2) : ''}</td>

            <td>${Number(row.normal_p) > 0 ? Number(row.normal_p).toFixed(2) : ''}</td>
            <td>${Number(row.special_p) > 0 ? Number(row.special_p).toFixed(2) : ''}</td>
            <td class="bg-blue-light bold">${Number(row.avg_p) > 0 ? Number(row.avg_p).toFixed(2) : ''}</td>

            <td>${Number(row.normal_pp) > 0 ? Number(row.normal_pp).toFixed(2) : ''}</td>
            <td>${Number(row.special_pp) > 0 ? Number(row.special_pp).toFixed(2) : ''}</td>
            <td class="bg-blue-light bold">${Number(row.avg_pp) > 0 ? Number(row.avg_pp).toFixed(2) : ''}</td>

            <td class="bg-green-light bold">${Number(row.avg_total) > 0 ? Number(row.avg_total).toFixed(2) : ''}</td>
          </tr>
        `;
      });

      if (rows.length > 0) {
        tableRows += `
          <tr class="gt-row">
            <td class="left pl bg-gray-header">รวมทั้งหมด</td>
            <td>${Number(grandTotal.normal_ab) > 0 ? Number(grandTotal.normal_ab).toFixed(2) : '0'}</td>
            <td>${Number(grandTotal.special_ab) > 0 ? Number(grandTotal.special_ab).toFixed(2) : '0'}</td>
            <td class="bg-blue-dark">${Number(grandTotal.avg_ab) > 0 ? Number(grandTotal.avg_ab).toFixed(2) : '0'}</td>
            
            <td>${Number(grandTotal.normal_c) > 0 ? Number(grandTotal.normal_c).toFixed(2) : '0'}</td>
            <td>${Number(grandTotal.special_c) > 0 ? Number(grandTotal.special_c).toFixed(2) : '0'}</td>
            <td class="bg-blue-dark">${Number(grandTotal.avg_c) > 0 ? Number(grandTotal.avg_c).toFixed(2) : '0'}</td>

            <td>${Number(grandTotal.normal_p) > 0 ? Number(grandTotal.normal_p).toFixed(2) : '0'}</td>
            <td>${Number(grandTotal.special_p) > 0 ? Number(grandTotal.special_p).toFixed(2) : '0'}</td>
            <td class="bg-blue-dark">${Number(grandTotal.avg_p) > 0 ? Number(grandTotal.avg_p).toFixed(2) : '0'}</td>

            <td>${Number(grandTotal.normal_pp) > 0 ? Number(grandTotal.normal_pp).toFixed(2) : '0'}</td>
            <td>${Number(grandTotal.special_pp) > 0 ? Number(grandTotal.special_pp).toFixed(2) : '0'}</td>
            <td class="bg-blue-dark">${Number(grandTotal.avg_pp) > 0 ? Number(grandTotal.avg_pp).toFixed(2) : '0'}</td>

            <td class="bg-green-dark">${Number(grandTotal.avg_total) > 0 ? Number(grandTotal.avg_total).toFixed(2) : '0'}</td>
          </tr>
        `;
      }

      const htmlContent = `
        <html>
          <head>
            <style>
              @font-face {
                font-family: 'THSarabun';
                src: url(data:font/truetype;charset=utf-8;base64,${fontBase64}) format('truetype');
                font-weight: normal;
                font-style: normal;
              }
              body { font-family: 'THSarabun', sans-serif; font-size: 13px; margin: 0; padding: 20px; }
              table { width: 100%; border-collapse: collapse; table-layout: fixed; }
              th, td { border: 1px solid #000; padding: 4px; text-align: right; }
              th { background-color: #d9d9d9; text-align: center; font-weight: bold; }
              .center { text-align: center; }
              .left { text-align: left; }
              .pl { padding-left: 10px; }
              .bold { font-weight: bold; }
              .bg-blue-light { background-color: #e6f2ff; }
              .bg-green-light { background-color: #e2efda; color: #375623; }
              .gt-row { font-weight: bold; }
              .bg-gray-header { background-color: #a6a6a6; }
              .bg-blue-dark { background-color: #bdd7ee; }
              .bg-green-dark { background-color: #a9d08e; }
              .title-box { text-align: center; margin-bottom: 15px; }
              h1 { font-size: 20px; margin: 0 0 5px 0; font-weight: bold; }
              h2 { font-size: 16px; margin: 0 0 5px 0; font-weight: bold; }
              p { margin: 0; font-size: 14px; color: #444; }
            </style>
          </head>
          <body>
            <div class="title-box">
              <h1>บริษัท วู้ดเวอร์ค จำกัด (${esc(branch_name || '')})</h1>
              <h2>รายงานเปรียบเทียบราคาขายเฉลี่ย ตามแผนกและเกรดไม้</h2>
              <p>ตั้งแต่วันที่ ${esc(start_date)} ถึงวันที่ ${esc(end_date)} สโตร์: ${esc(store_code || 'รวมทุกสโตร์')}</p>
            </div>
            <table>
              <thead>
                <tr>
                  <th rowspan="2" style="vertical-align: middle;">แผนก</th>
                  <th colspan="13">เฉลี่ยราคา</th>
                </tr>
                <tr>
                  <th>AB ปกติ</th><th>AB พิเศษ</th><th class="bg-blue-light">AB</th>
                  <th>C ปกติ</th><th>C พิเศษ</th><th class="bg-blue-light">C</th>
                  <th>P ปกติ</th><th>P พิเศษ</th><th class="bg-blue-light">P</th>
                  <th>PP ปกติ</th><th>PP พิเศษ</th><th class="bg-blue-light">PP</th>
                  <th class="bg-green-light">รวม</th>
                </tr>
              </thead>
              <tbody>
                ${tableRows}
              </tbody>
            </table>
          </body>
        </html>
      `;

      // 💡 โค้ดใหม่ (ใช้ Browser ตัวเดิม แต่เปิด Tab ใหม่)
      const pdfBuffer = await renderPdf(htmlContent, { 
        format: 'A4', 
        landscape: true, 
        printBackground: true,
        margin: { top: '10mm', bottom: '10mm', left: '10mm', right: '10mm' }
      }, req);

      res.setHeader('Content-Type', 'application/pdf');
      res.setHeader('Content-Disposition', 'inline; filename="average_price_report.pdf"');
      res.send(pdfBuffer);

    } catch (error) {
      console.error(error);
      res.status(500).json({ success: false, message: 'Error generating PDF' });
    }
  },

  // เพิ่มเข้าไปใน reportController
  getProductionThickMil: async (req, res) => {
    try {
      const { branch_id, start_date, end_date, grade, store_code } = req.query;

      if (!branch_id || !start_date || !end_date) {
        return res.status(400).json({ success: false, message: 'ระบุพารามิเตอร์ไม่ครบถ้วน' });
      }

      const rows = await ReportModel.getProductionThickMilReport({ branch_id, start_date, end_date, grade, store_code });

      // 1. คำนวณยอดรวมทั้งหมด (Grand Total) และ สรุปสัดส่วนความยาว
      let grand_total_volumn = 0;
      let grand_total_amount = 0;
      const lengthSummaryMap = {};

      rows.forEach(row => {
        const vol = Number(row.ab_volumn) || 0;
        const amt = Number(row.ab_amount) || 0;
        const len = row.length;
        
        grand_total_volumn += vol;
        grand_total_amount += amt;

        if (!lengthSummaryMap[len]) lengthSummaryMap[len] = 0;
        lengthSummaryMap[len] += vol;
      });

      // 2. จัดกลุ่มข้อมูล (Thick_Mil -> Length -> WoodCode)
      const grouped = rows.reduce((acc, row) => {
        const tm = row.thick_mil;
        const l = row.length;
        const vol = Number(row.ab_volumn) || 0;
        const amt = Number(row.ab_amount) || 0;

        if (!acc[tm]) {
          acc[tm] = { thick_mil: tm, thick: row.thick, lengths: {}, total_volumn: 0, total_amount: 0 };
        }

        if (!acc[tm].lengths[l]) {
          acc[tm].lengths[l] = { length: l, items: [], sub_volumn: 0, sub_amount: 0 };
        }

        acc[tm].lengths[l].items.push({
          wood_code: row.wood_code,
          ab_volumn: vol,
          ab_amount: amt,
          avg_price: vol > 0 ? amt / vol : 0
        });

        acc[tm].lengths[l].sub_volumn += vol;
        acc[tm].lengths[l].sub_amount += amt;
        acc[tm].total_volumn += vol;
        acc[tm].total_amount += amt;

        return acc;
      }, {});

      // 3. คำนวณเปอร์เซ็นต์ (% กว้าง, % ยาว, % ความหนา)
      const formattedData = Object.values(grouped).map(tmGroup => {
        const lengthsArr = Object.values(tmGroup.lengths).map(lenGroup => {
          lenGroup.items = lenGroup.items.map(item => {
             // % กว้าง (เทียบกับยอดรวมของความยาวนั้น)
             item.pct_width = lenGroup.sub_volumn > 0 ? (item.ab_volumn / lenGroup.sub_volumn) * 100 : 0;
             return item;
          });
          // % ยาว (เทียบกับยอดรวมของความหนา-มิลไม้นั้น)
          lenGroup.pct_length = tmGroup.total_volumn > 0 ? (lenGroup.sub_volumn / tmGroup.total_volumn) * 100 : 0;
          return lenGroup;
        });

        return {
          thick_mil: tmGroup.thick_mil,
          lengths: lengthsArr,
          total_volumn: tmGroup.total_volumn,
          total_amount: tmGroup.total_amount,
          // % หน้าไม้นี้ รวมพิเศษ (เทียบกับยอดรวมทั้งรายงาน)
          pct_thick_total: grand_total_volumn > 0 ? (tmGroup.total_volumn / grand_total_volumn) * 100 : 0,
          avg_price: tmGroup.total_volumn > 0 ? tmGroup.total_amount / tmGroup.total_volumn : 0
        };
      });

      // 4. สรุปสัดส่วนความยาวภาพรวม
      const lengthSummary = Object.keys(lengthSummaryMap).sort((a,b) => Number(a) - Number(b)).map(len => {
         const vol = lengthSummaryMap[len];
         return {
           length: len,
           volumn: vol,
           pct: grand_total_volumn > 0 ? (vol / grand_total_volumn) * 100 : 0
         };
      });

      const grandTotal = {
        total_volumn: grand_total_volumn,
        total_amount: grand_total_amount,
        avg_price: grand_total_volumn > 0 ? grand_total_amount / grand_total_volumn : 0
      };

      res.json({
        success: true,
        data: formattedData,
        grandTotal,
        lengthSummary
      });

    } catch (error) {
      console.error('Report Error:', error);
      res.status(500).json({ success: false, message: 'เกิดข้อผิดพลาดในการดึงรายงาน' });
    }
  },
  
  // --- นำไปใส่ต่อท้ายใน reportController ---
  exportProductionThickMilExcel: async (req, res) => {
    try {
      const { start_date, end_date, branch_id, grade, store_code } = req.query;
      const { formattedData, grandTotal, lengthSummary } = await fetchProductionThickMilData(start_date, end_date, branch_id, grade, store_code);

      const workbook = new ExcelJS.Workbook();
      const worksheet = workbook.addWorksheet('Report');

      worksheet.columns = [
        { header: 'ขนาดไม้', key: 'col1', width: 20 },
        { header: '', key: 'col2', width: 15 },
        { header: grade, key: 'ab_vol', width: 15 },
        { header: '% กว้าง', key: 'pct_w', width: 15 },
        { header: '% ยาว', key: 'pct_l', width: 15 },
        { header: 'ราคา', key: 'price', width: 15 },
        { header: 'จำนวนเงิน', key: 'amount', width: 20 }
      ];

      worksheet.getRow(1).eachCell(cell => {
        cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFB4C6E7' } };
        cell.font = { bold: true };
        cell.alignment = { horizontal: 'center' };
      });
      worksheet.mergeCells('A1:B1');
      worksheet.getCell('A1').value = 'ขนาดไม้';

      formattedData.forEach(tmGroup => {
        const tmRow = worksheet.addRow(['ความหนา', `${tmGroup.thick_mil} mm`]);
        
        tmGroup.lengths.forEach(lenGroup => {
          lenGroup.items.forEach(item => {
            worksheet.addRow([
              '', item.wood_code,
              item.ab_volumn, `${item.pct_width.toFixed(2)}%`,
              '', item.avg_price > 0 ? item.avg_price : '', item.ab_amount
            ]);
          });
          
          const lenRow = worksheet.addRow([
            `รวมยาว ${lenGroup.length}`, '',
            lenGroup.sub_volumn, '', `${lenGroup.pct_length.toFixed(2)}%`,
            '', lenGroup.sub_amount
          ]);
          lenRow.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFFFF2CC' } };
          lenRow.font = { bold: true };
        });

        const thickRow = worksheet.addRow([
          `รวมหนา ${tmGroup.thick_mil} mm`, '', tmGroup.total_volumn, '', '', '', tmGroup.total_amount
        ]);
        thickRow.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFC6E0B4' } };
        thickRow.font = { bold: true };

        const pctRow = worksheet.addRow(['% หน้าไม้นี้ รวมพิเศษ', '', tmGroup.pct_thick_total]);
        pctRow.getCell(3).numFmt = '0.00"%"';
        pctRow.getCell(3).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFFFE699' } };
        pctRow.getCell(3).font = { color: { argb: 'FFC00000' }, bold: true };

        const avgRow = worksheet.addRow(['ราคาเฉลี่ย', '', tmGroup.avg_price]);
        avgRow.getCell(3).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFFF0000' } };
        avgRow.getCell(3).font = { color: { argb: 'FFFFFFFF' }, bold: true };
      });

      if (grandTotal) {
        const gtRow = worksheet.addRow(['รวม ลบ. ฟุต ทั้งหมด', '', grandTotal.total_volumn, '100%', '', '', grandTotal.total_amount]);
        gtRow.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF8EA9DB' } };
        gtRow.font = { bold: true };
        
        const gtAvgRow = worksheet.addRow(['ราคาเฉลี่ย', '', grandTotal.avg_price]);
        gtAvgRow.getCell(3).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFFFE699' } };
        gtAvgRow.getCell(3).font = { color: { argb: 'FFC00000' }, bold: true };
        gtAvgRow.font = { bold: true };
      }

      // ตีเส้นขอบตารางและกำหนดฟอนต์ TH Sarabun
      worksheet.eachRow({ includeEmpty: true }, function(row) {
        row.eachCell({ includeEmpty: true }, function(cell) {
          // กำหนดฟอนต์ TH Sarabun โดยคงสไตล์เดิมไว้ (เช่น ตัวหนา หรือสี)
          cell.font = {
            ...(cell.font || {}),
            name: 'TH SarabunPSK',
            size: cell.font?.size || 16 
          };

          if (!cell.border) {
            cell.border = { top: {style:'thin'}, left: {style:'thin'}, bottom: {style:'thin'}, right: {style:'thin'} };
          }
        });
      });
      res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
      res.setHeader('Content-Disposition', 'attachment; filename=production_thick_mil.xlsx');
      appendExcelReportMeta(worksheet, await getReportMeta(req));
      await workbook.xlsx.write(res);
      res.end();
    } catch (error) {
      console.error(error);
      res.status(500).json({ success: false, message: 'Error Excel' });
    }
  },

  exportProductionThickMilPDF: async (req, res) => {
    try {
      const { start_date, end_date, branch_id, grade, store_code, branch_name } = req.query;
      const { formattedData, grandTotal, lengthSummary } = await fetchProductionThickMilData(start_date, end_date, branch_id, grade, store_code);

      const fs = require('fs');
      const path = require('path');
      const fontPath = path.join(__dirname, '../assets/fonts/THSarabunNew.ttf');
      let fontBase64 = fs.existsSync(fontPath) ? readFontCached(fontPath) : '';

      let rowsHtml = '';
      formattedData.forEach(tmGroup => {
        rowsHtml += `<tr><td class="left pl">ความหนา</td><td class="left pl">${tmGroup.thick_mil} mm</td><td colspan="5"></td></tr>`;
        
        tmGroup.lengths.forEach(lenGroup => {
          lenGroup.items.forEach(item => {
            rowsHtml += `
              <tr>
                <td></td><td class="left pl text-blue">${item.wood_code}</td>
                <td>${item.ab_volumn.toFixed(4)}</td><td class="text-gray">${item.pct_width.toFixed(2)}%</td>
                <td></td><td>${item.avg_price > 0 ? item.avg_price.toFixed(2) : ''}</td>
                <td>${item.ab_amount.toLocaleString(undefined, {minimumFractionDigits:2})}</td>
              </tr>`;
          });
          rowsHtml += `
            <tr class="bg-yellow bold">
              <td colspan="2" class="left pl">รวมยาว ${lenGroup.length}</td>
              <td>${lenGroup.sub_volumn.toFixed(4)}</td><td></td>
              <td>${lenGroup.pct_length.toFixed(2)}%</td><td></td>
              <td>${lenGroup.sub_amount.toLocaleString(undefined, {minimumFractionDigits:2})}</td>
            </tr>`;
        });
        
        rowsHtml += `
          <tr class="bg-green bold text-green-dark border-b">
            <td colspan="2" class="left pl">รวมหนา ${tmGroup.thick_mil} mm</td>
            <td>${tmGroup.total_volumn.toFixed(4)}</td><td colspan="3"></td>
            <td>${tmGroup.total_amount.toLocaleString(undefined, {minimumFractionDigits:2})}</td>
          </tr>
          <tr><td colspan="2" class="left pl">% หน้าไม้นี้ รวมพิเศษ</td><td class="bg-yellow-light bold text-red">${tmGroup.pct_thick_total.toFixed(2)}%</td><td colspan="4"></td></tr>
          <tr><td colspan="2" class="left pl">ราคาเฉลี่ย</td><td class="bg-red bold text-white">${tmGroup.avg_price.toFixed(2)}</td><td colspan="4"></td></tr>
        `;
      });

      if(grandTotal) {
        rowsHtml += `
          <tr class="bg-blue bold border-t">
            <td colspan="2" class="left pl">รวม ลบ. ฟุต ทั้งหมด</td><td class="text-blue-dark">${grandTotal.total_volumn.toFixed(4)}</td>
            <td>100%</td><td colspan="2"></td><td class="text-blue-dark">${grandTotal.total_amount.toLocaleString(undefined, {minimumFractionDigits:2})}</td>
          </tr>
          <tr class="bg-gray bold">
            <td colspan="2" class="left pl">ราคาเฉลี่ย</td><td class="bg-yellow-light text-red">${grandTotal.avg_price.toFixed(2)}</td><td colspan="4"></td>
          </tr>
        `;
      }

      let summaryHtml = '';
      if(lengthSummary.length > 0) {
        lengthSummary.forEach(sum => {
          summaryHtml += `<tr><td class="left pl">รวมปริมาตร ${sum.length} ม.</td><td>${sum.volumn.toFixed(4)}</td><td>${sum.pct.toFixed(2)}%</td></tr>`;
        });
        summaryHtml += `<tr class="bg-gray bold"><td class="left pl">รวมปริมาตรทั้งหมด</td><td>${grandTotal.total_volumn.toFixed(2)}</td><td>100.00%</td></tr>`;
      }

      const htmlContent = `
        <html><head><style>
          @font-face { font-family: 'THSarabun'; src: url(data:font/truetype;charset=utf-8;base64,${fontBase64}) format('truetype'); }
          body { font-family: 'THSarabun', sans-serif; font-size: 13px; margin: 0; padding: 20px; }
          table { width: 100%; border-collapse: collapse; }
          th, td { border: 1px solid #777; padding: 4px; text-align: right; }
          th { background-color: #b4c6e7; font-weight: bold; text-align: center; }
          .left { text-align: left; } .pl { padding-left: 10px; } .bold { font-weight: bold; }
          .bg-yellow { background-color: #fff2cc; } .bg-green { background-color: #c6e0b4; }
          .bg-yellow-light { background-color: #ffe699; } .bg-red { background-color: #ff0000; }
          .bg-blue { background-color: #8ea9db; } .bg-gray { background-color: #e2e8f0; }
          .text-red { color: #c00000; } .text-white { color: #fff; }
          .text-blue { color: #1e3a8a; } .text-blue-dark { color: #1e3a8a; } .text-green-dark { color: #14532d; }
          .text-gray { color: #4b5563; }
          .border-b { border-bottom: 2px solid #555; } .border-t { border-top: 2px solid #555; }
        </style></head><body>
          <div style="text-align:center; margin-bottom:15px;">
            <h1 style="font-size:20px; margin:0;">บริษัท วู้ดเวอร์ค จำกัด (${esc(branch_name || '')})</h1>
            <h2 style="font-size:16px; margin:0;">รายงานการผลิต แยกตาม ความหนา-มิลไม้</h2>
            <p style="margin:0;">ตั้งแต่วันที่ ${esc(start_date)} ถึง ${esc(end_date)}</p>
          </div>
          <table>
            <thead><tr><th colspan="2">ขนาดไม้</th><th>${esc(grade)}</th><th>% กว้าง</th><th>% ยาว</th><th>ราคา</th><th>จำนวนเงิน</th></tr></thead>
            <tbody>${rowsHtml}</tbody>
          </table>
          <div style="width:50%; margin-top:20px;">
            <table>
              <thead><tr><th style="background:#f3f4f6; text-align:left;">สรุปสัดส่วนความยาว</th><th style="background:#f3f4f6;">ปริมาตร</th><th style="background:#f3f4f6;">เปอร์เซ็นต์</th></tr></thead>
              <tbody>${summaryHtml}</tbody>
            </table>
          </div>
        </body></html>
      `;

      // const puppeteer = require('puppeteer');
      // 💡 โค้ดใหม่ (ใช้ Browser ตัวเดิม แต่เปิด Tab ใหม่)
      const pdfBuffer = await renderPdf(htmlContent, { 
        format: 'A4', 
        landscape: true, 
        printBackground: true,
        margin: { top: '10mm', bottom: '10mm', left: '10mm', right: '10mm' }
      }, req);

      res.setHeader('Content-Type', 'application/pdf');
      res.setHeader('Content-Disposition', 'inline; filename="report.pdf"');
      res.send(pdfBuffer);
    } catch (error) {
      console.error(error);
      res.status(500).json({ success: false, message: 'Error PDF' });
    }
  },

  getSawerPerformance: async (req, res) => {
    try {
      const { branch_id, start_date, end_date, report_format } = req.query;

      if (!branch_id || !start_date || !end_date) {
        return res.status(400).json({ success: false, message: 'ระบุพารามิเตอร์ไม่ครบถ้วน' });
      }

      // เรียกใช้ Helper ฟังก์ชันเดียวจบ
      const { formattedData, grandTotal, avgPerSet } = await reportController.fetchSawerPerfDataHelper(branch_id, start_date, end_date, report_format);

      res.json({
        success: true,
        data: formattedData,
        grandTotal,
        avgPerSet
      });
    } catch (error) {
      console.error('Report Error:', error);
      res.status(500).json({ success: false, message: 'เกิดข้อผิดพลาดในการดึงรายงานสรุปผลงานนายม้า' });
    }
  },
  // --- Helper Function สำหรับดึงและคำนวณข้อมูลนายม้า (ลดความซ้ำซ้อน) ---
  fetchSawerPerfDataHelper: async (branch_id, start_date, end_date, reportFormat) => {
    let rows;
    // 💡 แก้ไข: แปลงค่าเป็น String ก่อนเปรียบเทียบ หรือใช้ '2'
    if (String(reportFormat) === '2') {
      rows = await ReportModel.getSawerPerformanceReportFormat2({ branch_id, start_date, end_date });
    } else {
      rows = await ReportModel.getSawerPerformanceReport({ branch_id, start_date, end_date });
    }

    let gt = {
      vol_normal_ab: 0, vol_special_ab: 0, vol_ab: 0,
      vol_normal_c: 0, vol_special_c: 0, vol_c: 0,
      vol_normal_p: 0, vol_special_p: 0, vol_p: 0,
      vol_normal_pp: 0, vol_special_pp: 0, vol_pp: 0,
      total_volumn: 0
    };

    rows.forEach(row => {
      gt.vol_normal_ab += Number(row.vol_normal_ab || 0); gt.vol_special_ab += Number(row.vol_special_ab || 0); gt.vol_ab += Number(row.vol_ab || 0);
      gt.vol_normal_c += Number(row.vol_normal_c || 0); gt.vol_special_c += Number(row.vol_special_c || 0); gt.vol_c += Number(row.vol_c || 0);
      gt.vol_normal_p += Number(row.vol_normal_p || 0); gt.vol_special_p += Number(row.vol_special_p || 0); gt.vol_p += Number(row.vol_p || 0);
      gt.vol_normal_pp += Number(row.vol_normal_pp || 0); gt.vol_special_pp += Number(row.vol_special_pp || 0); gt.vol_pp += Number(row.vol_pp || 0);
      gt.total_volumn += Number(row.total_volumn || 0);
    });

    const formattedData = rows.map(row => ({
      ...row,
      pct_normal_ab: gt.vol_normal_ab > 0 ? (Number(row.vol_normal_ab) / gt.vol_normal_ab) * 100 : 0,
      pct_special_ab: gt.vol_special_ab > 0 ? (Number(row.vol_special_ab) / gt.vol_special_ab) * 100 : 0,
      pct_ab: gt.vol_ab > 0 ? (Number(row.vol_ab) / gt.vol_ab) * 100 : 0,
      pct_normal_c: gt.vol_normal_c > 0 ? (Number(row.vol_normal_c) / gt.vol_normal_c) * 100 : 0,
      pct_special_c: gt.vol_special_c > 0 ? (Number(row.vol_special_c) / gt.vol_special_c) * 100 : 0,
      pct_c: gt.vol_c > 0 ? (Number(row.vol_c) / gt.vol_c) * 100 : 0,
      pct_normal_p: gt.vol_normal_p > 0 ? (Number(row.vol_normal_p) / gt.vol_normal_p) * 100 : 0,
      pct_special_p: gt.vol_special_p > 0 ? (Number(row.vol_special_p) / gt.vol_special_p) * 100 : 0,
      pct_p: gt.vol_p > 0 ? (Number(row.vol_p) / gt.vol_p) * 100 : 0,
      pct_normal_pp: gt.vol_normal_pp > 0 ? (Number(row.vol_normal_pp) / gt.vol_normal_pp) * 100 : 0,
      pct_special_pp: gt.vol_special_pp > 0 ? (Number(row.vol_special_pp) / gt.vol_special_pp) * 100 : 0,
      pct_pp: gt.vol_pp > 0 ? (Number(row.vol_pp) / gt.vol_pp) * 100 : 0,
      pct_total: gt.total_volumn > 0 ? (Number(row.total_volumn) / gt.total_volumn) * 100 : 0,
    }));

    const rowCount = rows.length;
    const avgPerSet = {
      vol_normal_ab: rowCount > 0 ? gt.vol_normal_ab / rowCount : 0, vol_special_ab: rowCount > 0 ? gt.vol_special_ab / rowCount : 0, vol_ab: rowCount > 0 ? gt.vol_ab / rowCount : 0,
      vol_normal_c: rowCount > 0 ? gt.vol_normal_c / rowCount : 0, vol_special_c: rowCount > 0 ? gt.vol_special_c / rowCount : 0, vol_c: rowCount > 0 ? gt.vol_c / rowCount : 0,
      vol_normal_p: rowCount > 0 ? gt.vol_normal_p / rowCount : 0, vol_special_p: rowCount > 0 ? gt.vol_special_p / rowCount : 0, vol_p: rowCount > 0 ? gt.vol_p / rowCount : 0,
      vol_normal_pp: rowCount > 0 ? gt.vol_normal_pp / rowCount : 0, vol_special_pp: rowCount > 0 ? gt.vol_special_pp / rowCount : 0, vol_pp: rowCount > 0 ? gt.vol_pp / rowCount : 0,
      total_volumn: rowCount > 0 ? gt.total_volumn / rowCount : 0,
    };

    return { formattedData, grandTotal: gt, avgPerSet };
  },

  // --- ฟังก์ชัน สร้างไฟล์ Excel สรุปผลงานนายม้า ---
  exportSawerPerformanceExcel: async (req, res) => {
    try {
      // 💡 แก้ไข: เพิ่ม report_format เข้าไปในการรับค่า
      const { branch_id, start_date, end_date, report_format } = req.query;
      const { formattedData, grandTotal, avgPerSet } = await reportController.fetchSawerPerfDataHelper(branch_id, start_date, end_date, report_format);

      const workbook = new ExcelJS.Workbook();
      const worksheet = workbook.addWorksheet('Sawer Performance');

      // กำหนดความกว้างคอลัมน์
      worksheet.columns = [
        { key: 'col1', width: 15 }, { key: 'col2', width: 25 }, { key: 'col3', width: 20 },
        { key: 'ab1', width: 10 }, { key: 'ab2', width: 10 }, { key: 'ab3', width: 10 },
        { key: 'c1', width: 10 }, { key: 'c2', width: 10 }, { key: 'c3', width: 10 },
        { key: 'p1', width: 10 }, { key: 'p2', width: 10 }, { key: 'p3', width: 10 },
        { key: 'pp1', width: 10 }, { key: 'pp2', width: 10 }, { key: 'pp3', width: 10 },
        { key: 'total', width: 12 }
      ];

      // สร้าง Header
      worksheet.mergeCells('A1:A2'); worksheet.getCell('A1').value = 'แผนก';
      worksheet.mergeCells('B1:B2'); worksheet.getCell('B1').value = 'นายม้า';
      worksheet.mergeCells('C1:C2'); worksheet.getCell('C1').value = 'แหล่งที่มา';
      
      worksheet.mergeCells('D1:F1'); worksheet.getCell('D1').value = 'AB';
      worksheet.mergeCells('G1:I1'); worksheet.getCell('G1').value = 'C';
      worksheet.mergeCells('J1:L1'); worksheet.getCell('J1').value = 'P';
      worksheet.mergeCells('M1:O1'); worksheet.getCell('M1').value = 'PP';
      worksheet.mergeCells('P1:P2'); worksheet.getCell('P1').value = 'รวม';

      const subHeaders = ['AB', 'AB พิเศษ', 'รวม AB', 'C', 'C พิเศษ', 'รวม C', 'P ปกติ', 'P พิเศษ', 'P', 'PP ปกติ', 'PP พิเศษ', 'PP'];
      subHeaders.forEach((text, i) => {
        worksheet.getCell(2, i + 4).value = text;
      });

      // จัดสไตล์ Header
      worksheet.eachRow({ min: 1, max: 2 }, row => {
        row.eachCell(cell => {
          cell.font = { bold: true };
          cell.alignment = { horizontal: 'center', vertical: 'middle' };
          cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFF2F2F2' } };
          cell.border = { top: {style:'thin'}, left: {style:'thin'}, bottom: {style:'thin'}, right: {style:'thin'} };
        });
      });

      // ใส่ข้อมูล
      formattedData.forEach(row => {
        const volRow = worksheet.addRow([
          row.department, row.sawer, row.source,
          Number(row.vol_normal_ab) || null, Number(row.vol_special_ab) || null, Number(row.vol_ab) || null,
          Number(row.vol_normal_c) || null, Number(row.vol_special_c) || null, Number(row.vol_c) || null,
          Number(row.vol_normal_p) || null, Number(row.vol_special_p) || null, Number(row.vol_p) || null,
          Number(row.vol_normal_pp) || null, Number(row.vol_special_pp) || null, Number(row.vol_pp) || null,
          Number(row.total_volumn) || null
        ]);

        const pctRow = worksheet.addRow([
          '', '', '',
          row.pct_normal_ab > 0 ? (row.pct_normal_ab/100) : '', row.pct_special_ab > 0 ? (row.pct_special_ab/100) : '', row.pct_ab > 0 ? (row.pct_ab/100) : '',
          row.pct_normal_c > 0 ? (row.pct_normal_c/100) : '', row.pct_special_c > 0 ? (row.pct_special_c/100) : '', row.pct_c > 0 ? (row.pct_c/100) : '',
          row.pct_normal_p > 0 ? (row.pct_normal_p/100) : '', row.pct_special_p > 0 ? (row.pct_special_p/100) : '', row.pct_p > 0 ? (row.pct_p/100) : '',
          row.pct_normal_pp > 0 ? (row.pct_normal_pp/100) : '', row.pct_special_pp > 0 ? (row.pct_special_pp/100) : '', row.pct_pp > 0 ? (row.pct_pp/100) : '',
          row.pct_total > 0 ? (row.pct_total/100) : ''
        ]);

        worksheet.mergeCells(`A${volRow.number}:A${pctRow.number}`);
        worksheet.mergeCells(`B${volRow.number}:B${pctRow.number}`);
        worksheet.mergeCells(`C${volRow.number}:C${pctRow.number}`);

        for(let i=4; i<=16; i++) {
          volRow.getCell(i).numFmt = '#,##0.00';
          pctRow.getCell(i).numFmt = '0.00%';
          pctRow.getCell(i).font = { color: { argb: 'FF808080' } };
        }

        volRow.eachCell({ includeEmpty: true }, cell => cell.border = { top: {style:'thin'}, left: {style:'thin'}, right: {style:'thin'} });
        pctRow.eachCell({ includeEmpty: true }, cell => cell.border = { bottom: {style:'thin'}, left: {style:'thin'}, right: {style:'thin'} });
      });

      // ใส่ Grand Total
      if (grandTotal) {
        const gtRow = worksheet.addRow(['รวมทั้งหมด', '', '', grandTotal.vol_normal_ab, grandTotal.vol_special_ab, grandTotal.vol_ab, grandTotal.vol_normal_c, grandTotal.vol_special_c, grandTotal.vol_c, grandTotal.vol_normal_p, grandTotal.vol_special_p, grandTotal.vol_p, grandTotal.vol_normal_pp, grandTotal.vol_special_pp, grandTotal.vol_pp, grandTotal.total_volumn]);
        worksheet.mergeCells(`A${gtRow.number}:C${gtRow.number}`);
        gtRow.font = { bold: true };
        gtRow.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFD9D9D9' } };
        for(let i=4; i<=16; i++) gtRow.getCell(i).numFmt = '#,##0.00';
      }

      if (avgPerSet) {
        const avgRow = worksheet.addRow(['เฉลี่ย ลบ.ฟ./ชุด', '', '', avgPerSet.vol_normal_ab, avgPerSet.vol_special_ab, avgPerSet.vol_ab, avgPerSet.vol_normal_c, avgPerSet.vol_special_c, avgPerSet.vol_c, avgPerSet.vol_normal_p, avgPerSet.vol_special_p, avgPerSet.vol_p, avgPerSet.vol_normal_pp, avgPerSet.vol_special_pp, avgPerSet.vol_pp, avgPerSet.total_volumn]);
        worksheet.mergeCells(`A${avgRow.number}:C${avgRow.number}`);
        avgRow.font = { bold: true };
        avgRow.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFA6A6A6' } };
        for(let i=4; i<=16; i++) avgRow.getCell(i).numFmt = '#,##0.00';
      }

      worksheet.eachRow({ includeEmpty: true }, row => {
        row.eachCell({ includeEmpty: true }, cell => {
          // 1. ตั้งค่า Font เป็น TH Sarabun New โดยรักษาค่าเดิม (เช่น ตัวหนา หรือ สี) ไว้
          cell.font = {
            ...(cell.font || {}),
            name: 'TH Sarabun New',
            size: cell.font?.size || 16 // ฟอนต์ Sarabun แนะนำให้ใช้ขนาด 14-16
          };

          // 2. ตีเส้นขอบตาราง
          if (!cell.border) {
            cell.border = { top: {style:'thin'}, left: {style:'thin'}, bottom: {style:'thin'}, right: {style:'thin'} };
          }
        });
      });

      res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
      res.setHeader('Content-Disposition', 'attachment; filename=sawer_performance.xlsx');
      appendExcelReportMeta(worksheet, await getReportMeta(req));
      await workbook.xlsx.write(res);
      res.end();
    } catch (error) {
      console.error(error);
      res.status(500).json({ success: false, message: 'Error generating Excel' });
    }
  },

  // --- ฟังก์ชัน สร้างไฟล์ PDF สรุปผลงานนายม้า ---
  exportSawerPerformancePDF: async (req, res) => {
    try {
      // 💡 แก้ไข: เพิ่ม report_format เข้าไปในการรับค่า
      const { branch_id, start_date, end_date, branch_name, report_format } = req.query;
      const { formattedData, grandTotal, avgPerSet } = await reportController.fetchSawerPerfDataHelper(branch_id, start_date, end_date, report_format);

      const fs = require('fs');
      const path = require('path');
      const fontPath = path.join(__dirname, '../assets/fonts/THSarabunNew.ttf');
      let fontBase64 = fs.existsSync(fontPath) ? readFontCached(fontPath) : '';

      let rowsHtml = '';
      formattedData.forEach((row) => {
        rowsHtml += `
          <tr class="bg-white">
            <td rowspan="2" class="left pl">${row.department || ''}</td>
            <td rowspan="2" class="left pl text-gray">${row.sawer || ''}</td>
            <td rowspan="2" class="left pl text-gray">${row.source || ''}</td>
            <td class="text-blue">${Number(row.vol_normal_ab) > 0 ? Number(row.vol_normal_ab).toFixed(2) : ''}</td>
            <td class="text-blue">${Number(row.vol_special_ab) > 0 ? Number(row.vol_special_ab).toFixed(2) : ''}</td>
            <td class="text-blue-dark bold">${Number(row.vol_ab) > 0 ? Number(row.vol_ab).toFixed(2) : ''}</td>
            <td>${Number(row.vol_normal_c) > 0 ? Number(row.vol_normal_c).toFixed(2) : ''}</td>
            <td>${Number(row.vol_special_c) > 0 ? Number(row.vol_special_c).toFixed(2) : ''}</td>
            <td class="bold">${Number(row.vol_c) > 0 ? Number(row.vol_c).toFixed(2) : ''}</td>
            <td>${Number(row.vol_normal_p) > 0 ? Number(row.vol_normal_p).toFixed(2) : ''}</td>
            <td>${Number(row.vol_special_p) > 0 ? Number(row.vol_special_p).toFixed(2) : ''}</td>
            <td class="bold">${Number(row.vol_p) > 0 ? Number(row.vol_p).toFixed(2) : ''}</td>
            <td>${Number(row.vol_normal_pp) > 0 ? Number(row.vol_normal_pp).toFixed(2) : ''}</td>
            <td>${Number(row.vol_special_pp) > 0 ? Number(row.vol_special_pp).toFixed(2) : ''}</td>
            <td class="bold">${Number(row.vol_pp) > 0 ? Number(row.vol_pp).toFixed(2) : ''}</td>
            <td class="bg-gray-light bold">${Number(row.total_volumn) > 0 ? Number(row.total_volumn).toFixed(2) : ''}</td>
          </tr>
          <tr class="bg-white text-gray">
            <td>${Number(row.pct_normal_ab) > 0 ? Number(row.pct_normal_ab).toFixed(2) + '%' : ''}</td>
            <td>${Number(row.pct_special_ab) > 0 ? Number(row.pct_special_ab).toFixed(2) + '%' : ''}</td>
            <td>${Number(row.pct_ab) > 0 ? Number(row.pct_ab).toFixed(2) + '%' : ''}</td>
            <td>${Number(row.pct_normal_c) > 0 ? Number(row.pct_normal_c).toFixed(2) + '%' : ''}</td>
            <td>${Number(row.pct_special_c) > 0 ? Number(row.pct_special_c).toFixed(2) + '%' : ''}</td>
            <td>${Number(row.pct_c) > 0 ? Number(row.pct_c).toFixed(2) + '%' : ''}</td>
            <td>${Number(row.pct_normal_p) > 0 ? Number(row.pct_normal_p).toFixed(2) + '%' : ''}</td>
            <td>${Number(row.pct_special_p) > 0 ? Number(row.pct_special_p).toFixed(2) + '%' : ''}</td>
            <td>${Number(row.pct_p) > 0 ? Number(row.pct_p).toFixed(2) + '%' : ''}</td>
            <td>${Number(row.pct_normal_pp) > 0 ? Number(row.pct_normal_pp).toFixed(2) + '%' : ''}</td>
            <td>${Number(row.pct_special_pp) > 0 ? Number(row.pct_special_pp).toFixed(2) + '%' : ''}</td>
            <td>${Number(row.pct_pp) > 0 ? Number(row.pct_pp).toFixed(2) + '%' : ''}</td>
            <td class="bg-gray-light">${Number(row.pct_total) > 0 ? Number(row.pct_total).toFixed(2) + '%' : ''}</td>
          </tr>
        `;
      });

      if (grandTotal && avgPerSet && formattedData.length > 0) {
        rowsHtml += `
          <tr class="bg-gray-mid bold border-t">
            <td colspan="3" class="center tracking">รวมทั้งหมด</td>
            <td>${grandTotal.vol_normal_ab > 0 ? grandTotal.vol_normal_ab.toFixed(2) : ''}</td>
            <td>${grandTotal.vol_special_ab > 0 ? grandTotal.vol_special_ab.toFixed(2) : ''}</td>
            <td>${grandTotal.vol_ab > 0 ? grandTotal.vol_ab.toFixed(2) : ''}</td>
            <td>${grandTotal.vol_normal_c > 0 ? grandTotal.vol_normal_c.toFixed(2) : ''}</td>
            <td>${grandTotal.vol_special_c > 0 ? grandTotal.vol_special_c.toFixed(2) : ''}</td>
            <td>${grandTotal.vol_c > 0 ? grandTotal.vol_c.toFixed(2) : ''}</td>
            <td>${grandTotal.vol_normal_p > 0 ? grandTotal.vol_normal_p.toFixed(2) : ''}</td>
            <td>${grandTotal.vol_special_p > 0 ? grandTotal.vol_special_p.toFixed(2) : ''}</td>
            <td>${grandTotal.vol_p > 0 ? grandTotal.vol_p.toFixed(2) : ''}</td>
            <td>${grandTotal.vol_normal_pp > 0 ? grandTotal.vol_normal_pp.toFixed(2) : ''}</td>
            <td>${grandTotal.vol_special_pp > 0 ? grandTotal.vol_special_pp.toFixed(2) : ''}</td>
            <td>${grandTotal.vol_pp > 0 ? grandTotal.vol_pp.toFixed(2) : ''}</td>
            <td>${grandTotal.total_volumn > 0 ? grandTotal.total_volumn.toFixed(2) : ''}</td>
          </tr>
          <tr class="bg-gray-dark bold">
            <td colspan="3" class="center tracking">เฉลี่ย ลบ.ฟ./ชุด</td>
            <td>${avgPerSet.vol_normal_ab > 0 ? avgPerSet.vol_normal_ab.toFixed(2) : ''}</td>
            <td>${avgPerSet.vol_special_ab > 0 ? avgPerSet.vol_special_ab.toFixed(2) : ''}</td>
            <td>${avgPerSet.vol_ab > 0 ? avgPerSet.vol_ab.toFixed(2) : ''}</td>
            <td>${avgPerSet.vol_normal_c > 0 ? avgPerSet.vol_normal_c.toFixed(2) : ''}</td>
            <td>${avgPerSet.vol_special_c > 0 ? avgPerSet.vol_special_c.toFixed(2) : ''}</td>
            <td>${avgPerSet.vol_c > 0 ? avgPerSet.vol_c.toFixed(2) : ''}</td>
            <td>${avgPerSet.vol_normal_p > 0 ? avgPerSet.vol_normal_p.toFixed(2) : ''}</td>
            <td>${avgPerSet.vol_special_p > 0 ? avgPerSet.vol_special_p.toFixed(2) : ''}</td>
            <td>${avgPerSet.vol_p > 0 ? avgPerSet.vol_p.toFixed(2) : ''}</td>
            <td>${avgPerSet.vol_normal_pp > 0 ? avgPerSet.vol_normal_pp.toFixed(2) : ''}</td>
            <td>${avgPerSet.vol_special_pp > 0 ? avgPerSet.vol_special_pp.toFixed(2) : ''}</td>
            <td>${avgPerSet.vol_pp > 0 ? avgPerSet.vol_pp.toFixed(2) : ''}</td>
            <td>${avgPerSet.total_volumn > 0 ? avgPerSet.total_volumn.toFixed(2) : ''}</td>
          </tr>
        `;
      }

      const htmlContent = `
        <html><head><style>
          @font-face { font-family: 'THSarabun'; src: url(data:font/truetype;charset=utf-8;base64,${fontBase64}) format('truetype'); }
          body { font-family: 'THSarabun', sans-serif; font-size: 13px; margin: 0; padding: 20px; }
          table { width: 100%; border-collapse: collapse; }
          th, td { border: 1px solid #555; padding: 4px; text-align: right; }
          th { font-weight: bold; text-align: center; }
          .left { text-align: left; } .center { text-align: center; } .pl { padding-left: 6px; } 
          .bold { font-weight: bold; } .tracking { letter-spacing: 1px; }
          .bg-white { background-color: #ffffff; }
          .bg-gray-light { background-color: #f9fafb; }
          .bg-gray-mid { background-color: #d1d5db; }
          .bg-gray-dark { background-color: #9ca3af; }
          .text-gray { color: #6b7280; }
          .text-blue { color: #1e40af; }
          .text-blue-dark { color: #1e3a8a; }
          .border-t { border-top: 2px solid #333; }
        </style></head><body>
          <div style="text-align:center; margin-bottom:15px;">
            <h1 style="font-size:18px; margin:0;">บริษัท วู้ดเวอร์ค จำกัด (${esc(branch_name || '')})</h1>
            <h2 style="font-size:16px; margin:0; font-weight:normal;">รายงานสรุปผลงานนายม้า แยกตามเกรดคุณภาพไม้ (AB, C, P, PP)</h2>
            <p style="margin:0;">ตั้งแต่วันที่ ${esc(start_date)} ถึง ${esc(end_date)} สโตร์: ทั้งหมด</p>
            <p style="margin:0;">แหล่งที่มา: ทั้งหมด | ประเภทไม้: ทั้งหมด | กลุ่มไม้: ทั้งหมด</p>
          </div>
          <table>
            <thead style="background-color: #f3f4f6;">
              <tr>
                <th rowspan="2" class="align-middle">แผนก</th><th rowspan="2" class="align-middle">นายม้า</th><th rowspan="2" class="align-middle">แหล่งที่มา</th>
                <th colspan="3">AB</th><th colspan="3">C</th><th colspan="3">P</th><th colspan="3">PP</th><th rowspan="2" class="align-middle">รวม</th>
              </tr>
              <tr>
                <th>AB</th><th>AB พิเศษ</th><th>รวม AB</th>
                <th>C</th><th>C พิเศษ</th><th>รวม C</th>
                <th>P ปกติ</th><th>P พิเศษ</th><th>P</th>
                <th>PP ปกติ</th><th>PP พิเศษ</th><th>PP</th>
              </tr>
            </thead>
            <tbody>${rowsHtml}</tbody>
          </table>
          <div style="margin-top:50px; width:100%; display:flex; justify-content:space-between; text-align:center;">
            <div style="width:20%; display:inline-block;">.........................<br/><br/>ผู้รายงาน</div>
            <div style="width:20%; display:inline-block;">.........................<br/><br/>ผู้ตรวจสอบ</div>
            <div style="width:20%; display:inline-block;">.........................<br/><br/>ผู้พิจารณา</div>
            <div style="width:20%; display:inline-block;">.........................<br/><br/>ผู้อนุมัติ</div>
          </div>
        </body></html>
      `;

      // const puppeteer = require('puppeteer');
      // 💡 โค้ดใหม่ (ใช้ Browser ตัวเดิม แต่เปิด Tab ใหม่)
      const pdfBuffer = await renderPdf(htmlContent, { 
        format: 'A4', 
        landscape: true, 
        printBackground: true,
        margin: { top: '10mm', bottom: '10mm', left: '10mm', right: '10mm' }
      }, req);

      res.setHeader('Content-Type', 'application/pdf');
      res.setHeader('Content-Disposition', 'inline; filename="sawer_performance.pdf"');
      res.send(pdfBuffer);
    } catch (error) {
      console.error(error);
      res.status(500).json({ success: false, message: 'Error PDF' });
    }
  },

  // เพิ่มเข้าไปใน reportController
  getDailyProduction: async (req, res) => {
    try {
      const { branch_id, start_date, end_date } = req.query;

      if (!branch_id || !start_date || !end_date) {
        return res.status(400).json({ success: false, message: 'ระบุพารามิเตอร์ไม่ครบถ้วน' });
      }

      const rows = await ReportModel.getDailyProductionReport({ branch_id, start_date, end_date });

      // 1. เตรียมตัวแปรเก็บยอดรวมทั้งหมด (Grand Total)
      let gt = {
        vol_normal_ab: 0, vol_special_ab: 0,
        vol_normal_c: 0, vol_special_c: 0,
        vol_normal_p: 0, vol_special_p: 0,
        vol_normal_pp: 0, vol_special_pp: 0,
        total_volumn: 0
      };

      // 2. จัดกลุ่มข้อมูลแยกตาม "เดือน/ปี"
      const monthlyGroups = {};

      rows.forEach(row => {
        const d = new Date(row.produce_date);
        // สร้าง Key สำหรับจัดกลุ่ม เช่น "5/2025"
        const monthYear = `${d.getMonth() + 1}/${d.getFullYear()}`;

        if (!monthlyGroups[monthYear]) {
          monthlyGroups[monthYear] = {
            month_label: monthYear,
            days: [],
            monthly_total: {
              vol_normal_ab: 0, vol_special_ab: 0,
              vol_normal_c: 0, vol_special_c: 0,
              vol_normal_p: 0, vol_special_p: 0,
              vol_normal_pp: 0, vol_special_pp: 0,
              total_volumn: 0
            }
          };
        }

        // เก็บค่าปริมาตรรายวัน
        const dailyVols = {
          vol_normal_ab: Number(row.vol_normal_ab || 0),
          vol_special_ab: Number(row.vol_special_ab || 0),
          vol_normal_c: Number(row.vol_normal_c || 0),
          vol_special_c: Number(row.vol_special_c || 0),
          vol_normal_p: Number(row.vol_normal_p || 0),
          vol_special_p: Number(row.vol_special_p || 0),
          vol_normal_pp: Number(row.vol_normal_pp || 0),
          vol_special_pp: Number(row.vol_special_pp || 0),
          total_volumn: Number(row.total_volumn || 0)
        };

        // คำนวณ % สัดส่วนรายวัน
        const dailyPcts = {};
        for (const key in dailyVols) {
          if (key !== 'total_volumn') {
            dailyPcts[key] = dailyVols.total_volumn > 0 ? (dailyVols[key] / dailyVols.total_volumn) * 100 : 0;
          }
        }
        dailyPcts.total_volumn = dailyVols.total_volumn > 0 ? 100 : 0;

        // ดันข้อมูลรายวันเข้ากลุ่มของเดือนนั้นๆ
        monthlyGroups[monthYear].days.push({
          date: row.produce_date,
          vols: dailyVols,
          pcts: dailyPcts
        });

        // บวกรวมยอดรายวันเข้า "ยอดรวมประจำเดือน" และ "ยอดรวมทั้งหมด"
        for (const key in dailyVols) {
          monthlyGroups[monthYear].monthly_total[key] += dailyVols[key];
          gt[key] += dailyVols[key];
        }
      });

      // 3. คำนวณ % สัดส่วนประจำเดือน
      Object.values(monthlyGroups).forEach(group => {
        const mt = group.monthly_total;
        group.monthly_pcts = {};
        for (const key in mt) {
          if (key !== 'total_volumn') {
            group.monthly_pcts[key] = mt.total_volumn > 0 ? (mt[key] / mt.total_volumn) * 100 : 0;
          }
        }
        group.monthly_pcts.total_volumn = mt.total_volumn > 0 ? 100 : 0;
      });

      // 4. คำนวณ % สัดส่วนรวมทั้งหมด
      const gtPcts = {};
      for (const key in gt) {
        if (key !== 'total_volumn') {
          gtPcts[key] = gt.total_volumn > 0 ? (gt[key] / gt.total_volumn) * 100 : 0;
        }
      }
      gtPcts.total_volumn = gt.total_volumn > 0 ? 100 : 0;

      res.json({
        success: true,
        data: Object.values(monthlyGroups),
        grandTotal: { vols: gt, pcts: gtPcts }
      });

    } catch (error) {
      console.error('Report Error:', error);
      res.status(500).json({ success: false, message: 'เกิดข้อผิดพลาดในการดึงรายงานสรุปผลผลิตไม้รายวัน' });
    }
  },

  // --- Helper Function สำหรับรายงานผลผลิตไม้รายวันและรายเดือน ---
  fetchDailyProductionDataHelper: async (branch_id, start_date, end_date) => {
    const rows = await ReportModel.getDailyProductionReport({ branch_id, start_date, end_date });

    let gt = {
      vol_normal_ab: 0, vol_special_ab: 0,
      vol_normal_c: 0, vol_special_c: 0,
      vol_normal_p: 0, vol_special_p: 0,
      vol_normal_pp: 0, vol_special_pp: 0,
      total_volumn: 0
    };

    const monthlyGroups = {};

    rows.forEach(row => {
      const d = new Date(row.produce_date);
      const monthYear = `${d.getMonth() + 1}/${d.getFullYear()}`;

      if (!monthlyGroups[monthYear]) {
        monthlyGroups[monthYear] = {
          month_label: monthYear,
          days: [],
          monthly_total: {
            vol_normal_ab: 0, vol_special_ab: 0,
            vol_normal_c: 0, vol_special_c: 0,
            vol_normal_p: 0, vol_special_p: 0,
            vol_normal_pp: 0, vol_special_pp: 0,
            total_volumn: 0
          }
        };
      }

      const dailyVols = {
        vol_normal_ab: Number(row.vol_normal_ab || 0),
        vol_special_ab: Number(row.vol_special_ab || 0),
        vol_normal_c: Number(row.vol_normal_c || 0),
        vol_special_c: Number(row.vol_special_c || 0),
        vol_normal_p: Number(row.vol_normal_p || 0),
        vol_special_p: Number(row.vol_special_p || 0),
        vol_normal_pp: Number(row.vol_normal_pp || 0),
        vol_special_pp: Number(row.vol_special_pp || 0),
        total_volumn: Number(row.total_volumn || 0)
      };

      const dailyPcts = {};
      for (const key in dailyVols) {
        if (key !== 'total_volumn') {
          dailyPcts[key] = dailyVols.total_volumn > 0 ? (dailyVols[key] / dailyVols.total_volumn) * 100 : 0;
        }
      }
      dailyPcts.total_volumn = dailyVols.total_volumn > 0 ? 100 : 0;

      monthlyGroups[monthYear].days.push({
        date: row.produce_date,
        vols: dailyVols,
        pcts: dailyPcts
      });

      for (const key in dailyVols) {
        monthlyGroups[monthYear].monthly_total[key] += dailyVols[key];
        gt[key] += dailyVols[key];
      }
    });

    Object.values(monthlyGroups).forEach(group => {
      const mt = group.monthly_total;
      group.monthly_pcts = {};
      for (const key in mt) {
        if (key !== 'total_volumn') {
          group.monthly_pcts[key] = mt.total_volumn > 0 ? (mt[key] / mt.total_volumn) * 100 : 0;
        }
      }
      group.monthly_pcts.total_volumn = mt.total_volumn > 0 ? 100 : 0;
    });

    const gtPcts = {};
    for (const key in gt) {
      if (key !== 'total_volumn') {
        gtPcts[key] = gt.total_volumn > 0 ? (gt[key] / gt.total_volumn) * 100 : 0;
      }
    }
    gtPcts.total_volumn = gt.total_volumn > 0 ? 100 : 0;

    return { formattedData: Object.values(monthlyGroups), grandTotal: { vols: gt, pcts: gtPcts } };
  },

  // 💡 ปรับให้ฟังก์ชัน JSON เดิมไปใช้ Helper
  getDailyProduction: async (req, res) => {
    try {
      const { branch_id, start_date, end_date } = req.query;
      if (!branch_id || !start_date || !end_date) {
        return res.status(400).json({ success: false, message: 'ระบุพารามิเตอร์ไม่ครบถ้วน' });
      }

      const { formattedData, grandTotal } = await reportController.fetchDailyProductionDataHelper(branch_id, start_date, end_date);
      res.json({ success: true, data: formattedData, grandTotal });
    } catch (error) {
      console.error('Report Error:', error);
      res.status(500).json({ success: false, message: 'เกิดข้อผิดพลาดในการดึงรายงาน' });
    }
  },

  // --- ฟังก์ชัน สร้างไฟล์ Excel ---
  exportDailyProductionExcel: async (req, res) => {
    try {
      const { branch_id, start_date, end_date } = req.query;
      const { formattedData, grandTotal } = await reportController.fetchDailyProductionDataHelper(branch_id, start_date, end_date);

      const workbook = new ExcelJS.Workbook();
      const worksheet = workbook.addWorksheet('Daily Production');

      worksheet.columns = [
        { key: 'date', width: 20 },
        { key: 'ab1', width: 12 }, { key: 'ab2', width: 12 },
        { key: 'c1', width: 12 }, { key: 'c2', width: 12 },
        { key: 'p1', width: 12 }, { key: 'p2', width: 12 },
        { key: 'pp1', width: 12 }, { key: 'pp2', width: 12 },
        { key: 'total', width: 15 }
      ];

      const headerRow = worksheet.addRow(['วันที่ผลิต', 'AB', 'AB พิเศษ', 'C', 'C พิเศษ', 'P ปกติ', 'P พิเศษ', 'PP ปกติ', 'PP พิเศษ', 'รวม']);
      headerRow.eachCell(cell => {
        cell.font = { bold: true };
        cell.alignment = { horizontal: 'center', vertical: 'middle' };
        cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFD9D9D9' } };
        cell.border = { top: {style:'thin'}, left: {style:'thin'}, bottom: {style:'thin'}, right: {style:'thin'} };
      });

      formattedData.forEach(month => {
        month.days.forEach(day => {
          const dDate = new Date(day.date);
          const dateStr = `${String(dDate.getDate()).padStart(2, '0')}/${String(dDate.getMonth()+1).padStart(2, '0')}/${dDate.getFullYear()}`;
          
          const volRow = worksheet.addRow([
            dateStr,
            day.vols.vol_normal_ab || null, day.vols.vol_special_ab || null,
            day.vols.vol_normal_c || null, day.vols.vol_special_c || null,
            day.vols.vol_normal_p || null, day.vols.vol_special_p || null,
            day.vols.vol_normal_pp || null, day.vols.vol_special_pp || null,
            day.vols.total_volumn || null
          ]);

          const pctRow = worksheet.addRow([
            '',
            day.pcts.vol_normal_ab > 0 ? (day.pcts.vol_normal_ab/100) : '', day.pcts.vol_special_ab > 0 ? (day.pcts.vol_special_ab/100) : '',
            day.pcts.vol_normal_c > 0 ? (day.pcts.vol_normal_c/100) : '', day.pcts.vol_special_c > 0 ? (day.pcts.vol_special_c/100) : '',
            day.pcts.vol_normal_p > 0 ? (day.pcts.vol_normal_p/100) : '', day.pcts.vol_special_p > 0 ? (day.pcts.vol_special_p/100) : '',
            day.pcts.vol_normal_pp > 0 ? (day.pcts.vol_normal_pp/100) : '', day.pcts.vol_special_pp > 0 ? (day.pcts.vol_special_pp/100) : '',
            day.pcts.total_volumn > 0 ? (day.pcts.total_volumn/100) : ''
          ]);

          worksheet.mergeCells(`A${volRow.number}:A${pctRow.number}`);
          volRow.getCell(1).alignment = { vertical: 'middle' };

          for(let i=2; i<=10; i++) {
            volRow.getCell(i).numFmt = '#,##0.00';
            pctRow.getCell(i).numFmt = '0.00%';
            pctRow.getCell(i).font = { color: { argb: 'FF808080' } };
          }
          volRow.getCell(10).font = { bold: true };
          pctRow.getCell(10).font = { bold: true, color: { argb: 'FF808080' } };
        });

        const mVolRow = worksheet.addRow([`รวมรายเดือน : ${month.month_label}`, month.monthly_total.vol_normal_ab, month.monthly_total.vol_special_ab, month.monthly_total.vol_normal_c, month.monthly_total.vol_special_c, month.monthly_total.vol_normal_p, month.monthly_total.vol_special_p, month.monthly_total.vol_normal_pp, month.monthly_total.vol_special_pp, month.monthly_total.total_volumn]);
        const mPctRow = worksheet.addRow(['', month.monthly_pcts.vol_normal_ab/100, month.monthly_pcts.vol_special_ab/100, month.monthly_pcts.vol_normal_c/100, month.monthly_pcts.vol_special_c/100, month.monthly_pcts.vol_normal_p/100, month.monthly_pcts.vol_special_p/100, month.monthly_pcts.vol_normal_pp/100, month.monthly_pcts.vol_special_pp/100, month.monthly_pcts.total_volumn/100]);
        
        worksheet.mergeCells(`A${mVolRow.number}:A${mPctRow.number}`);
        mVolRow.getCell(1).alignment = { vertical: 'middle', horizontal: 'center' };
        mVolRow.getCell(1).font = { bold: true };
        
        for(let i=2; i<=10; i++) {
          mVolRow.getCell(i).numFmt = '#,##0.00'; mVolRow.getCell(i).font = { bold: true };
          mPctRow.getCell(i).numFmt = '0.00%'; mPctRow.getCell(i).font = { bold: true, color: { argb: 'FF808080' } };
        }
        mVolRow.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFF2F2F2' } };
        mPctRow.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFF2F2F2' } };
      });

      if (grandTotal) {
        const gtRow = worksheet.addRow(['รวมทั้งหมด', grandTotal.vols.vol_normal_ab, grandTotal.vols.vol_special_ab, grandTotal.vols.vol_normal_c, grandTotal.vols.vol_special_c, grandTotal.vols.vol_normal_p, grandTotal.vols.vol_special_p, grandTotal.vols.vol_normal_pp, grandTotal.vols.vol_special_pp, grandTotal.vols.total_volumn]);
        gtRow.font = { bold: true };
        gtRow.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFD9D9D9' } };
        gtRow.getCell(1).alignment = { horizontal: 'center' };
        for(let i=2; i<=10; i++) gtRow.getCell(i).numFmt = '#,##0.00';
      }

      worksheet.eachRow({ includeEmpty: true }, row => {
        row.eachCell({ includeEmpty: true }, cell => {
          if (!cell.border) cell.border = { top: {style:'thin'}, left: {style:'thin'}, bottom: {style:'thin'}, right: {style:'thin'} };
        });
      });

      res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
      res.setHeader('Content-Disposition', 'attachment; filename=daily_production.xlsx');
      appendExcelReportMeta(worksheet, await getReportMeta(req));
      await workbook.xlsx.write(res);
      res.end();
    } catch (error) {
      console.error(error);
      res.status(500).json({ success: false, message: 'Error generating Excel' });
    }
  },

  // --- ฟังก์ชัน สร้างไฟล์ PDF ---
  exportDailyProductionPDF: async (req, res) => {
    try {
      const { branch_id, start_date, end_date, branch_name } = req.query;
      const { formattedData, grandTotal } = await reportController.fetchDailyProductionDataHelper(branch_id, start_date, end_date);

      const fs = require('fs');
      const path = require('path');
      const fontPath = path.join(__dirname, '../assets/fonts/THSarabunNew.ttf');
      let fontBase64 = fs.existsSync(fontPath) ? readFontCached(fontPath) : '';

      let rowsHtml = '';
      formattedData.forEach((month) => {
        month.days.forEach(day => {
          const dDate = new Date(day.date);
          const dateStr = `${String(dDate.getDate()).padStart(2, '0')}/${String(dDate.getMonth()+1).padStart(2, '0')}/${dDate.getFullYear()}`;
          
          rowsHtml += `
            <tr class="bg-white">
              <td rowspan="2" class="left pl">${dateStr}</td>
              <td class="text-blue">${day.vols.vol_normal_ab > 0 ? day.vols.vol_normal_ab.toFixed(2) : ''}</td>
              <td class="text-blue">${day.vols.vol_special_ab > 0 ? day.vols.vol_special_ab.toFixed(2) : ''}</td>
              <td class="text-green">${day.vols.vol_normal_c > 0 ? day.vols.vol_normal_c.toFixed(2) : ''}</td>
              <td class="text-green">${day.vols.vol_special_c > 0 ? day.vols.vol_special_c.toFixed(2) : ''}</td>
              <td class="text-orange">${day.vols.vol_normal_p > 0 ? day.vols.vol_normal_p.toFixed(2) : ''}</td>
              <td class="text-orange">${day.vols.vol_special_p > 0 ? day.vols.vol_special_p.toFixed(2) : ''}</td>
              <td class="text-purple">${day.vols.vol_normal_pp > 0 ? day.vols.vol_normal_pp.toFixed(2) : ''}</td>
              <td class="text-purple">${day.vols.vol_special_pp > 0 ? day.vols.vol_special_pp.toFixed(2) : ''}</td>
              <td class="bg-gray-light bold">${day.vols.total_volumn > 0 ? day.vols.total_volumn.toFixed(2) : ''}</td>
            </tr>
            <tr class="bg-white text-gray">
              <td>${day.pcts.vol_normal_ab > 0 ? day.pcts.vol_normal_ab.toFixed(2) + '%' : ''}</td>
              <td>${day.pcts.vol_special_ab > 0 ? day.pcts.vol_special_ab.toFixed(2) + '%' : ''}</td>
              <td>${day.pcts.vol_normal_c > 0 ? day.pcts.vol_normal_c.toFixed(2) + '%' : ''}</td>
              <td>${day.pcts.vol_special_c > 0 ? day.pcts.vol_special_c.toFixed(2) + '%' : ''}</td>
              <td>${day.pcts.vol_normal_p > 0 ? day.pcts.vol_normal_p.toFixed(2) + '%' : ''}</td>
              <td>${day.pcts.vol_special_p > 0 ? day.pcts.vol_special_p.toFixed(2) + '%' : ''}</td>
              <td>${day.pcts.vol_normal_pp > 0 ? day.pcts.vol_normal_pp.toFixed(2) : ''}</td>
              <td>${day.pcts.vol_special_pp > 0 ? day.pcts.vol_special_pp.toFixed(2) + '%' : ''}</td>
              <td class="bg-gray-light">${day.pcts.total_volumn > 0 ? day.pcts.total_volumn.toFixed(2) + '%' : ''}</td>
            </tr>
          `;
        });

        rowsHtml += `
          <tr class="bg-gray-mid bold border-t">
            <td rowspan="2" class="center tracking">รวมรายเดือน : ${month.month_label}</td>
            <td class="text-blue">${month.monthly_total.vol_normal_ab > 0 ? month.monthly_total.vol_normal_ab.toFixed(2) : ''}</td>
            <td class="text-blue">${month.monthly_total.vol_special_ab > 0 ? month.monthly_total.vol_special_ab.toFixed(2) : ''}</td>
            <td class="text-green">${month.monthly_total.vol_normal_c > 0 ? month.monthly_total.vol_normal_c.toFixed(2) : ''}</td>
            <td class="text-green">${month.monthly_total.vol_special_c > 0 ? month.monthly_total.vol_special_c.toFixed(2) : ''}</td>
            <td class="text-orange">${month.monthly_total.vol_normal_p > 0 ? month.monthly_total.vol_normal_p.toFixed(2) : ''}</td>
            <td class="text-orange">${month.monthly_total.vol_special_p > 0 ? month.monthly_total.vol_special_p.toFixed(2) : ''}</td>
            <td class="text-purple">${month.monthly_total.vol_normal_pp > 0 ? month.monthly_total.vol_normal_pp.toFixed(2) : ''}</td>
            <td class="text-purple">${month.monthly_total.vol_special_pp > 0 ? month.monthly_total.vol_special_pp.toFixed(2) : ''}</td>
            <td class="bg-gray-dark">${month.monthly_total.total_volumn > 0 ? month.monthly_total.total_volumn.toFixed(2) : ''}</td>
          </tr>
          <tr class="bg-gray-mid bold text-gray">
            <td>${month.monthly_pcts.vol_normal_ab > 0 ? month.monthly_pcts.vol_normal_ab.toFixed(2) + '%' : ''}</td>
            <td>${month.monthly_pcts.vol_special_ab > 0 ? month.monthly_pcts.vol_special_ab.toFixed(2) + '%' : ''}</td>
            <td>${month.monthly_pcts.vol_normal_c > 0 ? month.monthly_pcts.vol_normal_c.toFixed(2) + '%' : ''}</td>
            <td>${month.monthly_pcts.vol_special_c > 0 ? month.monthly_pcts.vol_special_c.toFixed(2) + '%' : ''}</td>
            <td>${month.monthly_pcts.vol_normal_p > 0 ? month.monthly_pcts.vol_normal_p.toFixed(2) + '%' : ''}</td>
            <td>${month.monthly_pcts.vol_special_p > 0 ? month.monthly_pcts.vol_special_p.toFixed(2) + '%' : ''}</td>
            <td>${month.monthly_pcts.vol_normal_pp > 0 ? month.monthly_pcts.vol_normal_pp.toFixed(2) + '%' : ''}</td>
            <td>${month.monthly_pcts.vol_special_pp > 0 ? month.monthly_pcts.vol_special_pp.toFixed(2) + '%' : ''}</td>
            <td class="bg-gray-dark text-gray">${month.monthly_pcts.total_volumn > 0 ? month.monthly_pcts.total_volumn.toFixed(2) + '%' : ''}</td>
          </tr>
        `;
      });

      if (grandTotal && formattedData.length > 0) {
        rowsHtml += `
          <tr class="bg-gray-darker bold border-t text-sm">
            <td class="center tracking">รวมทั้งหมด</td>
            <td>${grandTotal.vols.vol_normal_ab > 0 ? grandTotal.vols.vol_normal_ab.toFixed(2) : ''}</td>
            <td>${grandTotal.vols.vol_special_ab > 0 ? grandTotal.vols.vol_special_ab.toFixed(2) : ''}</td>
            <td>${grandTotal.vols.vol_normal_c > 0 ? grandTotal.vols.vol_normal_c.toFixed(2) : ''}</td>
            <td>${grandTotal.vols.vol_special_c > 0 ? grandTotal.vols.vol_special_c.toFixed(2) : ''}</td>
            <td>${grandTotal.vols.vol_normal_p > 0 ? grandTotal.vols.vol_normal_p.toFixed(2) : ''}</td>
            <td>${grandTotal.vols.vol_special_p > 0 ? grandTotal.vols.vol_special_p.toFixed(2) : ''}</td>
            <td>${grandTotal.vols.vol_normal_pp > 0 ? grandTotal.vols.vol_normal_pp.toFixed(2) : ''}</td>
            <td>${grandTotal.vols.vol_special_pp > 0 ? grandTotal.vols.vol_special_pp.toFixed(2) : ''}</td>
            <td style="color: #000; background-color: #9ca3af;">${grandTotal.vols.total_volumn > 0 ? grandTotal.vols.total_volumn.toFixed(2) : ''}</td>
          </tr>
        `;
      }

      const htmlContent = `
        <html><head><style>
          @font-face { font-family: 'THSarabun'; src: url(data:font/truetype;charset=utf-8;base64,${fontBase64}) format('truetype'); }
          body { font-family: 'THSarabun', sans-serif; font-size: 13px; margin: 0; padding: 20px; }
          table { width: 100%; border-collapse: collapse; }
          th, td { border: 1px solid #555; padding: 4px; text-align: right; }
          th { font-weight: bold; text-align: center; background-color: #f3f4f6; }
          .left { text-align: left; } .center { text-align: center; } .pl { padding-left: 6px; } 
          .bold { font-weight: bold; } .tracking { letter-spacing: 1px; }
          .bg-white { background-color: #ffffff; }
          .bg-gray-light { background-color: #f9fafb; }
          .bg-gray-mid { background-color: #e5e7eb; }
          .bg-gray-dark { background-color: #d1d5db; }
          .bg-gray-darker { background-color: #9ca3af; color: #fff; }
          .text-gray { color: #6b7280; }
          .text-blue { color: #1e40af; }
          .text-green { color: #166534; }
          .text-orange { color: #9a3412; }
          .text-purple { color: #6b21a8; }
          .border-t { border-top: 2px solid #333; }
        </style></head><body>
          <div style="text-align:center; margin-bottom:15px;">
            <h1 style="font-size:18px; margin:0;">บริษัท วู้ดเวอร์ค จำกัด (${esc(branch_name || '')})</h1>
            <h2 style="font-size:16px; margin:0; font-weight:normal;">รายงานสรุปผลผลิตไม้รายวันและประจำเดือน</h2>
            <p style="margin:0;">ตั้งแต่วันที่ ${esc(start_date)} ถึง ${esc(end_date)}</p>
          </div>
          <table>
            <thead>
              <tr>
                <th>วันที่ผลิต</th>
                <th>AB</th><th>AB พิเศษ</th>
                <th>C</th><th>C พิเศษ</th>
                <th>P ปกติ</th><th>P พิเศษ</th>
                <th>PP ปกติ</th><th>PP พิเศษ</th>
                <th>รวม</th>
              </tr>
            </thead>
            <tbody>${rowsHtml}</tbody>
          </table>
        </body></html>
      `;

      // const puppeteer = require('puppeteer');
      // 💡 โค้ดใหม่ (ใช้ Browser ตัวเดิม แต่เปิด Tab ใหม่)
      const pdfBuffer = await renderPdf(htmlContent, { 
        format: 'A4', 
        landscape: true, 
        printBackground: true,
        margin: { top: '10mm', bottom: '10mm', left: '10mm', right: '10mm' }
      }, req);

      res.setHeader('Content-Type', 'application/pdf');
      res.setHeader('Content-Disposition', 'inline; filename="daily_production.pdf"');
      res.send(pdfBuffer);
    } catch (error) {
      console.error(error);
      res.status(500).json({ success: false, message: 'Error PDF' });
    }
  },
  
  // --- 💡 Helper Function สำหรับคำนวณรายงานความยาว ---
  // ประกาศฟังก์ชัน fetchSawerPerfLengthHelper แบบ async รับ parameter สาขา, วันเริ่มต้น, วันสิ้นสุด, กลุ่มเกรด, และรูปแบบรายงาน
  fetchSawerPerfLengthHelper: async (branch_id, start_date, end_date, grade_group, report_format) => {
    
    // ตรวจสอบว่ารูปแบบรายงานคือ '2' (แยกตามชุดเลื่อย) หรือไม่
    const isFormat2 = String(report_format) === '2';

    let rows; // เตรียมตัวแปรสำหรับรับข้อมูลดิบจากฐานข้อมูล
    
    // หากเป็นรูปแบบที่ 2 (แยกชุดเลื่อย)
    if (isFormat2) {
      // เรียกใช้ Model ดึงข้อมูลรูปแบบที่ 2 
      rows = await ReportModel.getSawerPerformanceByLengthReportFormat2({ branch_id, start_date, end_date, grade_group });
    } else {
      // หากไม่ใช่ เรียกใช้ Model ดึงข้อมูลรูปแบบที่ 1 (รวมยอดตามพนักงาน)
      rows = await ReportModel.getSawerPerformanceByLengthReport({ branch_id, start_date, end_date, grade_group });
    }

    // 💡 หาความยาวไม้ (Length) ทั้งหมดที่มีในผลลัพธ์
    // ใช้ map ดึงเฉพาะความยาว -> ใช้ Set ตัดตัวซ้ำ -> ใช้ filter เอาค่าว่าง(null) ทิ้ง -> ใช้ sort เรียงจากน้อยไปมาก
    const uniqueLengths = [...new Set(rows.map(r => r.length))].filter(l => l !== null).sort((a, b) => a - b);
    
    // 💡 กำหนดกลุ่มเกรดไม้ที่จะแสดงผล
    // ถ้าผู้ใช้เลือกกลุ่ม 'P_PP' ให้แสดงเกรด P และ PP ถ้าไม่ใช่ ให้แสดง AB, C, และ C_F (C สด)
    const expectedGrades = grade_group === 'P_PP' ? ['P', 'PP'] : ['AB', 'C', 'C_F'];

    // 💡 เตรียม Object สำหรับจัดกลุ่มข้อมูล (ตะกร้าหลัก)
    const employeeMap = {}; // ตะกร้าแยกตามพนักงาน
    const grandTotalMap = {}; // ตะกร้ารวมยอดสุทธิทั้งรายงาน (Grand Total)

    // 💡 สร้างช่องว่างใส่เลข 0 เตรียมไว้ให้ Grand Total ทุกเกรด และทุกความยาว (ป้องกันตารางแหว่ง)
    expectedGrades.forEach(g => {
      // สร้างกล่องสำหรับแต่ละเกรด
      grandTotalMap[g] = { lengths: {}, total: 0 };
      // สร้างช่องสำหรับแต่ละความยาวในเกรดนั้นๆ และใส่ค่า 0 รอไว้
      uniqueLengths.forEach(l => grandTotalMap[g].lengths[l] = 0);
    });
    
    // 💡 สร้างช่องว่างใส่เลข 0 เตรียมไว้ให้กล่อง "รวมทุกเกรด (ALL)" ของ Grand Total
    grandTotalMap['ALL'] = { lengths: {}, total: 0 };
    uniqueLengths.forEach(l => grandTotalMap['ALL'].lengths[l] = 0);

    let debugCounter = 0; // 💡 ตัวแปรช่วยล็อก ป้องกันไม่ให้ log รันเป็นพันบรรทัดจนเครื่องค้าง
    // 💡 เริ่มวนลูปอ่านข้อมูลดิบทีละบรรทัด (rows) ที่ได้จากฐานข้อมูล
    rows.forEach(row => {
      // สร้าง Key สำหรับอ้างอิงพนักงาน (ใช้รหัส_ชื่อ ป้องกันคนชื่อซ้ำ) ถ้าไม่มีรหัสให้ใช้ชื่อ ถ้าไม่มีชื่อให้ใส่ 'ไม่ระบุนายม้า'
      const empKey = row.employee_code ? `${row.employee_code}_${row.employee_name}` : (row.employee_name || 'ไม่ระบุนายม้า');
      // สร้าง Key สำหรับอ้างอิงแท่นเลื่อย ถ้าเป็น Format 2 ให้ใช้ชื่อแท่นเลื่อย ถ้าไม่ใช่ให้ยุบรวมเป็น 'ALL'
      const sawKey = isFormat2 ? (row.saw_name || 'ไม่ระบุ') : 'ALL';
      const g = row.grade; // เกรดไม้ของบรรทัดนี้
      const l = row.length; // ความยาวไม้ของบรรทัดนี้
      const vol = Number(row.total_volumn) || 0; // ปริมาตรไม้ของบรรทัดนี้ (แปลงเป็นตัวเลข ถ้าไม่มีให้เป็น 0)

      // 💡 ถ้าเพิ่งเคยเจอพนักงานคนนี้ (ยังไม่มีใน employeeMap) ให้สร้างตะกร้าของเขาเตรียมไว้
      if (!employeeMap[empKey]) {
        employeeMap[empKey] = {
           employee_code: row.employee_code, // รหัสพนักงาน
           employee_name: row.employee_name || 'ไม่ระบุ', // ชื่อพนักงาน
           saws: {}, // ตะกร้าย่อยสำหรับเก็บข้อมูลแยกตามแท่นเลื่อย
           // summary คือตะกร้ารวมยอดทุกแท่นเลื่อยของพนักงานคนนี้
           summary: { grades: {}, total_all_grades: { lengths: {}, total: 0 } } 
        };
        // ยัดค่า 0 เตรียมไว้ใน summary ให้ครบทุกเกรดและทุกความยาว (ป้องกันตารางแหว่ง)
        expectedGrades.forEach(eg => {
          employeeMap[empKey].summary.grades[eg] = { lengths: {}, total: 0 };
          uniqueLengths.forEach(ul => employeeMap[empKey].summary.grades[eg].lengths[ul] = 0);
        });
        // ยัดค่า 0 เตรียมไว้ในส่วนของผลรวมทุกเกรด (total_all_grades) ใน summary
        uniqueLengths.forEach(ul => employeeMap[empKey].summary.total_all_grades.lengths[ul] = 0);
      }

      // ดึงตะกร้าของพนักงานคนปัจจุบันมาอ้างอิง
      const emp = employeeMap[empKey];
      /*
      if(debugCounter === 0){
        console.log(emp);
      }
      */
      // 💡 ถ้าเพิ่งเคยเจอแท่นเลื่อยนี้ของพนักงานคนนี้ (ยังไม่มีใน saws) ให้สร้างตะกร้าย่อยของแท่นเลื่อยเตรียมไว้
      if (!emp.saws[sawKey]) {
        emp.saws[sawKey] = {
           saw_name: sawKey, // ชื่อแท่นเลื่อย
           grades: {}, // ตะกร้าย่อยสำหรับเก็บยอดแยกเกรดของแท่นเลื่อยนี้
           total_all_grades: { lengths: {}, total: 0 } // ตะกร้าสำหรับเก็บยอดรวมทุกเกรดของแท่นเลื่อยนี้
        };
        // ยัดค่า 0 เตรียมไว้ในกล่องแท่นเลื่อยให้ครบทุกเกรดและทุกความยาว
        expectedGrades.forEach(eg => {
          emp.saws[sawKey].grades[eg] = { lengths: {}, total: 0 };
          uniqueLengths.forEach(ul => emp.saws[sawKey].grades[eg].lengths[ul] = 0);
        });
        // ยัดค่า 0 เตรียมไว้ในส่วนผลรวมทุกเกรดของแท่นเลื่อยนี้
        uniqueLengths.forEach(ul => emp.saws[sawKey].total_all_grades.lengths[ul] = 0);
      }

      // ดึงตะกร้าแท่นเลื่อยปัจจุบันมาอ้างอิง
      const saw = emp.saws[sawKey];
      /*
      if(debugCounter === 0){
        console.log(saw);
      }
      */
      // 💡 ถ้าเกรดไม้และความยาวไม้ในบรรทัดนี้ ตรงกับโครงสร้างที่เราเตรียมไว้
      if (saw.grades[g] && l) {
        // บวกยอดปริมาตรสะสมเข้าตะกร้าแท่นเลื่อย (ยอดแยกเกรด)
        saw.grades[g].lengths[l] += vol; 
        saw.grades[g].total += vol;
        // บวกยอดปริมาตรสะสมเข้าตะกร้าแท่นเลื่อย (ยอดรวมทุกเกรด)
        saw.total_all_grades.lengths[l] += vol; 
        saw.total_all_grades.total += vol;
        
        // บวกยอดปริมาตรสะสมเข้าตะกร้ารวมพนักงาน (summary) (ยอดแยกเกรด)
        emp.summary.grades[g].lengths[l] += vol; 
        emp.summary.grades[g].total += vol;
        // บวกยอดปริมาตรสะสมเข้าตะกร้ารวมพนักงาน (summary) (ยอดรวมทุกเกรด)
        emp.summary.total_all_grades.lengths[l] += vol; 
        emp.summary.total_all_grades.total += vol;
        
        // บวกยอดปริมาตรสะสมเข้าตะกร้ารวมสุทธิทั้งรายงาน (Grand Total) (ยอดแยกเกรด)
        grandTotalMap[g].lengths[l] += vol; 
        grandTotalMap[g].total += vol;
        // บวกยอดปริมาตรสะสมเข้าตะกร้ารวมสุทธิทั้งรายงาน (Grand Total) (ยอดรวมทุกเกรด)
        grandTotalMap['ALL'].lengths[l] += vol; 
        grandTotalMap['ALL'].total += vol;
      }

      debugCounter++;
    });

    // 💡 แปลง Object employeeMap ให้เป็น Array เพื่อให้ง่ายต่อการนำไป map วาดตาราง 
    // และคำนวณหาเปอร์เซ็นต์สัดส่วน (%) ในขั้นตอนนี้
    const formattedData = Object.values(employeeMap).map(emp => {
      // ลูปเพื่อคำนวณ % สำหรับยอดในระดับแท่นเลื่อย
      Object.values(emp.saws).forEach(saw => {
        expectedGrades.forEach(g => {
          saw.grades[g].pcts = {}; // สร้างตะกร้าเก็บ %
          // คำนวณ % ของแต่ละความยาว = (ปริมาตรความยาวนั้น / ปริมาตรรวมของเกรดนั้น) * 100
          uniqueLengths.forEach(l => { 
              saw.grades[g].pcts[l] = saw.grades[g].total > 0 ? (saw.grades[g].lengths[l] / saw.grades[g].total) * 100 : 0; 
          });
          // % รวมของแต่ละเกรดจะตั้งเป็น 100 เสมอ ถ้ามียอดปริมาตร
          saw.grades[g].pct_total = saw.grades[g].total > 0 ? 100 : 0;
        });
        
        // คำนวณ % ของยอดรวมทุกเกรดในระดับแท่นเลื่อย
        saw.total_all_grades.pcts = {};
        uniqueLengths.forEach(l => { 
            saw.total_all_grades.pcts[l] = saw.total_all_grades.total > 0 ? (saw.total_all_grades.lengths[l] / saw.total_all_grades.total) * 100 : 0; 
        });
        saw.total_all_grades.pct_total = saw.total_all_grades.total > 0 ? 100 : 0;
      });

      // ลูปเพื่อคำนวณ % สำหรับยอดรวมพนักงาน (summary)
      expectedGrades.forEach(g => {
        emp.summary.grades[g].pcts = {};
        uniqueLengths.forEach(l => { 
            emp.summary.grades[g].pcts[l] = emp.summary.grades[g].total > 0 ? (emp.summary.grades[g].lengths[l] / emp.summary.grades[g].total) * 100 : 0; 
        });
        emp.summary.grades[g].pct_total = emp.summary.grades[g].total > 0 ? 100 : 0;
      });
      
      // คำนวณ % สำหรับยอดรวมทุกเกรดของพนักงาน
      emp.summary.total_all_grades.pcts = {};
      uniqueLengths.forEach(l => { 
          emp.summary.total_all_grades.pcts[l] = emp.summary.total_all_grades.total > 0 ? (emp.summary.total_all_grades.lengths[l] / emp.summary.total_all_grades.total) * 100 : 0; 
      });
      emp.summary.total_all_grades.pct_total = emp.summary.total_all_grades.total > 0 ? 100 : 0;

      return emp; // คืนค่าพนักงานที่คำนวณทุกอย่างเสร็จแล้วกลับเข้า Array
    });

    // 💡 ลูปเพื่อคำนวณ % สำหรับยอดรวมสุทธิทั้งรายงาน (Grand Total)
    expectedGrades.forEach(g => {
      grandTotalMap[g].pcts = {};
      uniqueLengths.forEach(l => { 
          grandTotalMap[g].pcts[l] = grandTotalMap[g].total > 0 ? (grandTotalMap[g].lengths[l] / grandTotalMap[g].total) * 100 : 0; 
      });
      grandTotalMap[g].pct_total = grandTotalMap[g].total > 0 ? 100 : 0;
    });

    // คำนวณ % สำหรับยอดรวมสุทธิทุกเกรดของรายงาน
    grandTotalMap['ALL'].pcts = {};
    uniqueLengths.forEach(l => { 
        grandTotalMap['ALL'].pcts[l] = grandTotalMap['ALL'].total > 0 ? (grandTotalMap['ALL'].lengths[l] / grandTotalMap['ALL'].total) * 100 : 0; 
    });
    grandTotalMap['ALL'].pct_total = grandTotalMap['ALL'].total > 0 ? 100 : 0;

    // 💡 ส่งมอบ Data Structure ทั้งหมดที่ปั้นเสร็จแล้ว กลับไปให้ Controller นำไปใช้วาด PDF หรือ Export ต่อ
    return { formattedData, grandTotalMap, uniqueLengths, expectedGrades };
  },
  /*
  // --- 💡 Helper Function สำหรับคำนวณรายงานความยาว ---
  fetchSawerPerfLengthHelper: async (branch_id, start_date, end_date, grade_group, report_format) => {
    const isFormat2 = String(report_format) === '2';

    let rows;
    if (isFormat2) {
      rows = await ReportModel.getSawerPerformanceByLengthReportFormat2({ branch_id, start_date, end_date, grade_group });
    } else {
      rows = await ReportModel.getSawerPerformanceByLengthReport({ branch_id, start_date, end_date, grade_group });
    }

    // 🛑 LOG 1: ดูหน้าตาข้อมูลดิบ (แบนๆ)
    console.log('\n=========================================');
    console.log('1. [ข้อมูลดิบจาก DB] จำนวนบรรทัดทั้งหมด:', rows.length);
    if (rows.length > 0) console.log('   ตัวอย่างแถวแรก:', rows[0]);

    const uniqueLengths = [...new Set(rows.map(r => r.length))].filter(l => l !== null).sort((a, b) => a - b);
    const expectedGrades = grade_group === 'P_PP' ? ['P', 'PP'] : ['AB', 'C', 'C_F'];

    // 🛑 LOG 2: ดูหัวคอลัมน์ที่เตรียมไว้
    console.log('\n2. [หัวคอลัมน์] ความยาวไม้ที่พบ:', uniqueLengths);
    console.log('   [หัวคอลัมน์] เกรดไม้ที่แสดง:', expectedGrades);

    const employeeMap = {};
    const grandTotalMap = {};

    expectedGrades.forEach(g => {
      grandTotalMap[g] = { lengths: {}, total: 0 };
      uniqueLengths.forEach(l => grandTotalMap[g].lengths[l] = 0);
    });
    grandTotalMap['ALL'] = { lengths: {}, total: 0 };
    uniqueLengths.forEach(l => grandTotalMap['ALL'].lengths[l] = 0);

    let debugCounter = 0; // 💡 ตัวแปรช่วยล็อก ป้องกันไม่ให้ log รันเป็นพันบรรทัดจนเครื่องค้าง

    rows.forEach(row => {
      const empKey = row.employee_code ? `${row.employee_code}_${row.employee_name}` : (row.employee_name || 'ไม่ระบุนายม้า');
      const sawKey = isFormat2 ? (row.saw_name || 'ไม่ระบุ') : 'ALL';
      const g = row.grade;
      const l = row.length;
      const vol = Number(row.total_volumn) || 0;

      if (!employeeMap[empKey]) {
        // 🛑 LOG 3: สร้างกล่องพนักงานใหม่ (จะโชว์แค่คนแรก)
        if (debugCounter === 0) console.log(`\n3. [สร้างกล่องพนักงานใหม่] พนักงานคนแรกคือ: ${empKey}`);

        employeeMap[empKey] = {
           employee_code: row.employee_code,
           employee_name: row.employee_name || 'ไม่ระบุ',
           saws: {},
           summary: { grades: {}, total_all_grades: { lengths: {}, total: 0 } }
        };
        expectedGrades.forEach(eg => {
          employeeMap[empKey].summary.grades[eg] = { lengths: {}, total: 0 };
          uniqueLengths.forEach(ul => employeeMap[empKey].summary.grades[eg].lengths[ul] = 0);
        });
        uniqueLengths.forEach(ul => employeeMap[empKey].summary.total_all_grades.lengths[ul] = 0);
      }

      const emp = employeeMap[empKey];

      if (!emp.saws[sawKey]) {
        // 🛑 LOG 4: สร้างกล่องแท่นเลื่อยใหม่
        if (debugCounter === 0) console.log(`4. [สร้างกล่องแท่นเลื่อยใหม่] ของพนักงาน: ${empKey} -> แท่นเลื่อย: ${sawKey}`);

        emp.saws[sawKey] = {
           saw_name: sawKey,
           grades: {},
           total_all_grades: { lengths: {}, total: 0 }
        };
        expectedGrades.forEach(eg => {
          emp.saws[sawKey].grades[eg] = { lengths: {}, total: 0 };
          uniqueLengths.forEach(ul => emp.saws[sawKey].grades[eg].lengths[ul] = 0);
        });
        uniqueLengths.forEach(ul => emp.saws[sawKey].total_all_grades.lengths[ul] = 0);
      }

      const saw = emp.saws[sawKey];

      if (saw.grades[g] && l) {
        saw.grades[g].lengths[l] += vol; saw.grades[g].total += vol;
        saw.total_all_grades.lengths[l] += vol; saw.total_all_grades.total += vol;
        emp.summary.grades[g].lengths[l] += vol; emp.summary.grades[g].total += vol;
        emp.summary.total_all_grades.lengths[l] += vol; emp.summary.total_all_grades.total += vol;
        grandTotalMap[g].lengths[l] += vol; grandTotalMap[g].total += vol;
        grandTotalMap['ALL'].lengths[l] += vol; grandTotalMap['ALL'].total += vol;

        // 🛑 LOG 5: ดูการบวกยอดเข้าไปในช่อง
        if (debugCounter === 0) {
            console.log(`5. [ยัดข้อมูลสำเร็จ] เกรด: ${g} | ยาว: ${l} -> โยนปริมาตร +${vol} ลงช่องตาราง`);
            console.log(`   ตอนนี้ช่อง "เกรด ${g} ความยาว ${l}" มียอดสะสม = ${saw.grades[g].lengths[l]}`);
            debugCounter++; // บวก counter เพื่อหยุด log ในบรรทัดถัดๆ ไป
        }
      }
    });

    // 🛑 LOG 6: กางโครงสร้าง JSON ดูผลลัพธ์ของพนักงานคนแรกแบบเต็มๆ (ก่อนคิดเปอร์เซ็นต์)
    console.log('\n6. [โครงสร้างก่อนคำนวณ %] กาง Object ของพนักงานคนแรกดูข้างใน:');
    const firstEmpKey = Object.keys(employeeMap)[0];
    if (firstEmpKey) {
        console.log(JSON.stringify(employeeMap[firstEmpKey], null, 2)); // null, 2 ทำให้ JSON ขึ้นบรรทัดใหม่สวยงาม
    }

    const formattedData = Object.values(employeeMap).map(emp => {
      Object.values(emp.saws).forEach(saw => {
        expectedGrades.forEach(g => {
          saw.grades[g].pcts = {};
          uniqueLengths.forEach(l => { saw.grades[g].pcts[l] = saw.grades[g].total > 0 ? (saw.grades[g].lengths[l] / saw.grades[g].total) * 100 : 0; });
          saw.grades[g].pct_total = saw.grades[g].total > 0 ? 100 : 0;
        });
        saw.total_all_grades.pcts = {};
        uniqueLengths.forEach(l => { saw.total_all_grades.pcts[l] = saw.total_all_grades.total > 0 ? (saw.total_all_grades.lengths[l] / saw.total_all_grades.total) * 100 : 0; });
        saw.total_all_grades.pct_total = saw.total_all_grades.total > 0 ? 100 : 0;
      });

      expectedGrades.forEach(g => {
        emp.summary.grades[g].pcts = {};
        uniqueLengths.forEach(l => { emp.summary.grades[g].pcts[l] = emp.summary.grades[g].total > 0 ? (emp.summary.grades[g].lengths[l] / emp.summary.grades[g].total) * 100 : 0; });
        emp.summary.grades[g].pct_total = emp.summary.grades[g].total > 0 ? 100 : 0;
      });
      emp.summary.total_all_grades.pcts = {};
      uniqueLengths.forEach(l => { emp.summary.total_all_grades.pcts[l] = emp.summary.total_all_grades.total > 0 ? (emp.summary.total_all_grades.lengths[l] / emp.summary.total_all_grades.total) * 100 : 0; });
      emp.summary.total_all_grades.pct_total = emp.summary.total_all_grades.total > 0 ? 100 : 0;

      return emp;
    });

    expectedGrades.forEach(g => {
      grandTotalMap[g].pcts = {};
      uniqueLengths.forEach(l => { grandTotalMap[g].pcts[l] = grandTotalMap[g].total > 0 ? (grandTotalMap[g].lengths[l] / grandTotalMap[g].total) * 100 : 0; });
      grandTotalMap[g].pct_total = grandTotalMap[g].total > 0 ? 100 : 0;
    });

    grandTotalMap['ALL'].pcts = {};
    uniqueLengths.forEach(l => { grandTotalMap['ALL'].pcts[l] = grandTotalMap['ALL'].total > 0 ? (grandTotalMap['ALL'].lengths[l] / grandTotalMap['ALL'].total) * 100 : 0; });
    grandTotalMap['ALL'].pct_total = grandTotalMap['ALL'].total > 0 ? 100 : 0;

    // 🛑 LOG 7: เสร็จสิ้นการจัดกลุ่ม
    console.log('\n7. [เสร็จสิ้น] จำนวนพนักงานที่ประมวลผลจัดกลุ่มเสร็จ:', formattedData.length, 'คน');
    console.log('=========================================\n');

    return { formattedData, grandTotalMap, uniqueLengths, expectedGrades };
  },
  */
  // --- API สำหรับหน้าเว็บ ---
  getSawerPerformanceByLength: async (req, res) => {
    try {
      const { branch_id, start_date, end_date, grade_group, report_format } = req.query;
      if (!branch_id || !start_date || !end_date || !grade_group) return res.status(400).json({ success: false, message: 'ระบุพารามิเตอร์ไม่ครบถ้วน' });

      const { formattedData, grandTotalMap, uniqueLengths, expectedGrades } = await reportController.fetchSawerPerfLengthHelper(branch_id, start_date, end_date, grade_group, report_format);

      res.json({ success: true, data: formattedData, grandTotal: grandTotalMap, uniqueLengths, expectedGrades });
    } catch (error) {
      console.error('Report Error:', error);
      res.status(500).json({ success: false, message: 'เกิดข้อผิดพลาดในการดึงรายงานแยกตามความยาว' });
    }
  },
  
  // --- API สำหรับ Export Excel ---
  exportSawerPerformanceLengthExcel: async (req, res) => {
    try {
      const { branch_id, start_date, end_date, grade_group, report_format } = req.query;
      const { formattedData, grandTotalMap, uniqueLengths, expectedGrades } = await reportController.fetchSawerPerfLengthHelper(branch_id, start_date, end_date, grade_group, report_format);
      const isFormat2 = String(report_format) === '2';

      const workbook = new ExcelJS.Workbook();
      const worksheet = workbook.addWorksheet('Report');

      // 1. สร้าง Header 1 (กลุ่มเกรด)
      const header1 = ['รหัส-ชื่อนายม้า'];
      if (isFormat2) header1.push('รหัสแผนก');
      expectedGrades.forEach(g => {
        header1.push(`${g === 'C_F' ? 'C สด' : g} (ลูกบาศก์ฟุต)`);
        uniqueLengths.forEach(() => header1.push('')); 
      });
      header1.push('รวม (ลูกบาศก์ฟุต)');
      uniqueLengths.forEach(() => header1.push(''));

      const h1Row = worksheet.addRow(header1);
      h1Row.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFD9D9D9' } };
      h1Row.font = { bold: true };
      h1Row.alignment = { horizontal: 'center', vertical: 'middle' };

      // 2. สร้าง Header 2 (ความยาว)
      const header2 = [''];
      if (isFormat2) header2.push('');
      expectedGrades.forEach(() => {
        uniqueLengths.forEach(l => header2.push(l));
        header2.push('รวม');
      });
      uniqueLengths.forEach(l => header2.push(l));
      header2.push('รวม');

      const h2Row = worksheet.addRow(header2);
      h2Row.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFF2F2F2' } };
      h2Row.font = { bold: true };
      h2Row.alignment = { horizontal: 'center', vertical: 'middle' };

      // Merge Cells ของ Header
      worksheet.mergeCells(1, 1, 2, 1); 
      let startCol = isFormat2 ? 3 : 2;
      if (isFormat2) worksheet.mergeCells(1, 2, 2, 2); 

      expectedGrades.forEach(() => {
        worksheet.mergeCells(1, startCol, 1, startCol + uniqueLengths.length);
        startCol += uniqueLengths.length + 1;
      });
      worksheet.mergeCells(1, startCol, 1, startCol + uniqueLengths.length); 

      // 3. วนลูปใส่ข้อมูล
      formattedData.forEach(emp => {
        const empNameDisplay = emp.employee_code ? `${emp.employee_code} ${emp.employee_name}` : emp.employee_name;

        if (isFormat2) {
          const saws = Object.values(emp.saws);
          let startRowNumber = 0; // 💡 สร้างตัวแปรเก็บจุดเริ่มต้นของนายม้า

          saws.forEach((saw, sIdx) => {
            const volRowData = sIdx === 0 ? [empNameDisplay, saw.saw_name] : ['', saw.saw_name];
            const pctRowData = ['', ''];

            expectedGrades.forEach(g => {
              uniqueLengths.forEach(l => {
                volRowData.push(saw.grades[g].lengths[l] || 0);
                pctRowData.push(saw.grades[g].pcts[l] ? (saw.grades[g].pcts[l]/100) : 0);
              });
              volRowData.push(saw.grades[g].total || 0);
              pctRowData.push(saw.grades[g].pct_total ? (saw.grades[g].pct_total/100) : 0);
            });

            uniqueLengths.forEach(l => {
              volRowData.push(saw.total_all_grades.lengths[l] || 0);
              pctRowData.push(saw.total_all_grades.pcts[l] ? (saw.total_all_grades.pcts[l]/100) : 0);
            });
            volRowData.push(saw.total_all_grades.total || 0);
            pctRowData.push(saw.total_all_grades.pct_total ? (saw.total_all_grades.pct_total/100) : 0);

            const vRow = worksheet.addRow(volRowData);
            const pRow = worksheet.addRow(pctRowData);

            if (sIdx === 0) startRowNumber = vRow.number; // 💡 เก็บเลขบรรทัดเริ่มต้นไว้

            for(let i = 3; i <= volRowData.length; i++) {
              vRow.getCell(i).numFmt = '#,##0.0000';
              pRow.getCell(i).numFmt = '0.00%';
              pRow.getCell(i).font = { color: { argb: 'FF808080' } };
            }
          });

          // 💡 สั่งผสานเซลล์ "รหัส-ชื่อนายม้า" หลังจากวาดข้อมูลย่อยครบแล้ว (ป้องกันช่องว่าง)
          if (startRowNumber > 0) {
            worksheet.mergeCells(`A${startRowNumber}:A${startRowNumber + (saws.length * 2) - 1}`);
            worksheet.getCell(`A${startRowNumber}`).alignment = { vertical: 'top', horizontal: 'left' };
          }

          // บรรทัดรวมพนักงาน (สีเขียว)
          const sumVolRow = ['รวม', ''];
          const sumPctRow = ['', ''];
          expectedGrades.forEach(g => {
            uniqueLengths.forEach(l => { sumVolRow.push(emp.summary.grades[g].lengths[l] || 0); sumPctRow.push(emp.summary.grades[g].pcts[l] ? (emp.summary.grades[g].pcts[l]/100) : 0); });
            sumVolRow.push(emp.summary.grades[g].total || 0); sumPctRow.push(emp.summary.grades[g].pct_total ? (emp.summary.grades[g].pct_total/100) : 0);
          });
          uniqueLengths.forEach(l => { sumVolRow.push(emp.summary.total_all_grades.lengths[l] || 0); sumPctRow.push(emp.summary.total_all_grades.pcts[l] ? (emp.summary.total_all_grades.pcts[l]/100) : 0); });
          sumVolRow.push(emp.summary.total_all_grades.total || 0); sumPctRow.push(emp.summary.total_all_grades.pct_total ? (emp.summary.total_all_grades.pct_total/100) : 0);

          const svRow = worksheet.addRow(sumVolRow);
          const spRow = worksheet.addRow(sumPctRow);
          svRow.font = { bold: true };
          
          worksheet.mergeCells(`A${svRow.number}:B${spRow.number}`);
          svRow.getCell(1).alignment = { horizontal: 'center', vertical: 'middle' };

          svRow.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFE2EFDA' } };
          spRow.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFE2EFDA' } };
          
          for(let i = 3; i <= sumVolRow.length; i++) {
            svRow.getCell(i).numFmt = '#,##0.0000';
            spRow.getCell(i).numFmt = '0.00%';
            spRow.getCell(i).font = { color: { argb: 'FF808080' } };
          }
        } else {
          // Format 1 (ไม่มีแผนก)
          const volRowData = [empNameDisplay];
          const pctRowData = [''];
          expectedGrades.forEach(g => {
            uniqueLengths.forEach(l => { volRowData.push(emp.summary.grades[g].lengths[l] || 0); pctRowData.push(emp.summary.grades[g].pcts[l] ? (emp.summary.grades[g].pcts[l]/100) : 0); });
            volRowData.push(emp.summary.grades[g].total || 0); pctRowData.push(emp.summary.grades[g].pct_total ? (emp.summary.grades[g].pct_total/100) : 0);
          });
          uniqueLengths.forEach(l => { volRowData.push(emp.summary.total_all_grades.lengths[l] || 0); pctRowData.push(emp.summary.total_all_grades.pcts[l] ? (emp.summary.total_all_grades.pcts[l]/100) : 0); });
          volRowData.push(emp.summary.total_all_grades.total || 0); pctRowData.push(emp.summary.total_all_grades.pct_total ? (emp.summary.total_all_grades.pct_total/100) : 0);

          const vRow = worksheet.addRow(volRowData);
          const pRow = worksheet.addRow(pctRowData);
          worksheet.mergeCells(`A${vRow.number}:A${pRow.number}`);

          for(let i = 2; i <= volRowData.length; i++) {
            vRow.getCell(i).numFmt = '#,##0.0000';
            pRow.getCell(i).numFmt = '0.00%';
            pRow.getCell(i).font = { color: { argb: 'FF808080' } };
          }
        }
      });

      // 4. แถว Grand Total
      if (grandTotalMap) {
        const gtVolRow = ['รวมทั้งหมด']; if (isFormat2) gtVolRow.push('');
        const gtPctRow = ['']; if (isFormat2) gtPctRow.push('');
        
        expectedGrades.forEach(g => {
          uniqueLengths.forEach(l => { gtVolRow.push(grandTotalMap[g].lengths[l] || 0); gtPctRow.push(grandTotalMap[g].pcts[l] ? (grandTotalMap[g].pcts[l]/100) : 0); });
          gtVolRow.push(grandTotalMap[g].total || 0); gtPctRow.push(grandTotalMap[g].pct_total ? (grandTotalMap[g].pct_total/100) : 0);
        });
        uniqueLengths.forEach(l => { gtVolRow.push(grandTotalMap['ALL'].lengths[l] || 0); gtPctRow.push(grandTotalMap['ALL'].pcts[l] ? (grandTotalMap['ALL'].pcts[l]/100) : 0); });
        gtVolRow.push(grandTotalMap['ALL'].total || 0); gtPctRow.push(grandTotalMap['ALL'].pct_total ? (grandTotalMap['ALL'].pct_total/100) : 0);

        const vRow = worksheet.addRow(gtVolRow);
        const pRow = worksheet.addRow(gtPctRow);
        vRow.font = { bold: true };
        vRow.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFD9D9D9' } };
        pRow.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFD9D9D9' } };
        
        if (isFormat2) {
          worksheet.mergeCells(`A${vRow.number}:B${pRow.number}`);
          vRow.getCell(1).alignment = { horizontal: 'center', vertical: 'middle' };
        } else {
          worksheet.mergeCells(`A${vRow.number}:A${pRow.number}`);
        }

        for(let i = isFormat2 ? 3 : 2; i <= gtVolRow.length; i++) {
          vRow.getCell(i).numFmt = '#,##0.0000';
          pRow.getCell(i).numFmt = '0.00%';
          pRow.getCell(i).font = { color: { argb: 'FF808080' } };
        }
      }

      worksheet.eachRow({ includeEmpty: true }, row => {
        row.eachCell({ includeEmpty: true }, cell => {
          // 1. ตั้งค่า Font เป็น TH Sarabun New โดยรักษาค่าเดิม (เช่น ตัวหนา หรือ สี) ไว้
          cell.font = {
            ...(cell.font || {}),
            name: 'TH SarabunPSK',
            size: cell.font?.size || 16 // ฟอนต์ Sarabun แนะนำให้ใช้ขนาด 14-16
          };

          // 2. ตีเส้นขอบตาราง
          if (!cell.border) {
            cell.border = { top: {style:'thin'}, left: {style:'thin'}, bottom: {style:'thin'}, right: {style:'thin'} };
          }
        });
      });

      res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
      res.setHeader('Content-Disposition', 'attachment; filename=sawer_length.xlsx');
      appendExcelReportMeta(worksheet, await getReportMeta(req));
      await workbook.xlsx.write(res);
      res.end();
    } catch (error) {
      console.error(error);
      res.status(500).json({ success: false, message: 'Error generating Excel' });
    }
  },

  // --- API สำหรับ Export PDF ---
  exportSawerPerformanceLengthPDF: async (req, res) => {
    try {
      const { branch_id, start_date, end_date, grade_group, report_format, branch_name } = req.query;
      const { formattedData, grandTotalMap, uniqueLengths, expectedGrades } = await reportController.fetchSawerPerfLengthHelper(branch_id, start_date, end_date, grade_group, report_format);
      const isFormat2 = String(report_format) === '2';

      const fs = require('fs');
      const path = require('path');
      const fontPath = path.join(__dirname, '../assets/fonts/THSarabunNew.ttf');
      let fontBase64 = fs.existsSync(fontPath) ? readFontCached(fontPath) : '';

      const formatGradeLabel = (g) => g === 'C_F' ? 'C สด' : g;
      const allGradesLabel = expectedGrades.map(formatGradeLabel).join('+');

      let theadHtml = `
        <tr style="background-color: #d1d5db; page-break-inside: avoid;">
          <th rowspan="2" style="width: 150px;">รหัส-ชื่อนายม้า</th>
          ${isFormat2 ? '<th rowspan="2" style="width: 80px;">รหัสแผนก</th>' : ''}
          ${expectedGrades.map(g => `<th colspan="${uniqueLengths.length + 1}">${formatGradeLabel(g)} (ลบ.ฟุต)</th>`).join('')}
          <th colspan="${uniqueLengths.length + 1}" style="background-color: #9ca3af;">${allGradesLabel} (ลบ.ฟุต)</th>
        </tr>
        <tr style="background-color: #e5e7eb; page-break-inside: avoid;">
          ${expectedGrades.map(() => uniqueLengths.map(l => `<th>${l}</th>`).join('') + '<th>รวม</th>').join('')}
          ${uniqueLengths.map(l => `<th style="background-color: #d1d5db;">${l}</th>`).join('')}
          <th style="background-color: #9ca3af;">รวม</th>
        </tr>
      `;

      let tbodyHtml = '';
      formattedData.forEach((emp) => {
        const empName = emp.employee_code ? `${emp.employee_code} ${emp.employee_name}` : emp.employee_name;

        if (isFormat2) {
          const saws = Object.values(emp.saws);
          // แบ่งชุดเลื่อยเป็นก้อนละไม่เกิน 8 ชุดต่อ <tbody> เพื่อไม่ให้สูงเกิน 1 หน้ากระดาษ
          // ทำให้ page-break-inside: avoid ทำงานได้จริง และไม่เกิดช่องว่างเมื่อตัดข้ามหน้า
          const MAX_SAWS_PER_CHUNK = 8;

          const buildEmpSummaryRows = () => {
            let sumVol = `<tr class="bold" style="background-color: #e2efda; border-top: 1px solid #000;"><td colspan="2" rowspan="2" class="center" style="vertical-align: middle;">รวม</td>`;
            let sumPct = `<tr class="text-xs" style="background-color: #e2efda; border-bottom: 2px solid #555;">`;
            expectedGrades.forEach(g => {
              uniqueLengths.forEach(l => {
                sumVol += `<td>${emp.summary.grades[g].lengths[l] > 0 ? emp.summary.grades[g].lengths[l].toFixed(4) : '0.0000'}</td>`;
                sumPct += `<td class="text-gray">${emp.summary.grades[g].pcts[l] > 0 ? emp.summary.grades[g].pcts[l].toFixed(2) + '%' : '0.00%'}</td>`;
              });
              sumVol += `<td style="background-color: #c6e0b4;">${emp.summary.grades[g].total > 0 ? emp.summary.grades[g].total.toFixed(4) : '0.0000'}</td>`;
              sumPct += `<td class="text-gray" style="background-color: #c6e0b4;">${emp.summary.grades[g].pct_total > 0 ? emp.summary.grades[g].pct_total.toFixed(2) + '%' : '0.00%'}</td>`;
            });
            uniqueLengths.forEach(l => {
              sumVol += `<td style="background-color: #c6e0b4;">${emp.summary.total_all_grades.lengths[l] > 0 ? emp.summary.total_all_grades.lengths[l].toFixed(4) : '0.0000'}</td>`;
              sumPct += `<td class="text-gray" style="background-color: #c6e0b4;">${emp.summary.total_all_grades.pcts[l] > 0 ? emp.summary.total_all_grades.pcts[l].toFixed(2) + '%' : '0.00%'}</td>`;
            });
            sumVol += `<td style="background-color: #a9d08e; color: #14532d;">${emp.summary.total_all_grades.total > 0 ? emp.summary.total_all_grades.total.toFixed(4) : '0.0000'}</td></tr>`;
            sumPct += `<td class="text-gray" style="background-color: #a9d08e;">${emp.summary.total_all_grades.pct_total > 0 ? emp.summary.total_all_grades.pct_total.toFixed(2) + '%' : '0.00%'}</td></tr>`;
            return sumVol + sumPct;
          };

          if (saws.length === 0) {
            tbodyHtml += `<tbody style="page-break-inside: avoid;">${buildEmpSummaryRows()}</tbody>`;
          } else {
            for (let start = 0; start < saws.length; start += MAX_SAWS_PER_CHUNK) {
              const chunk = saws.slice(start, start + MAX_SAWS_PER_CHUNK);
              const isLastChunk = start + MAX_SAWS_PER_CHUNK >= saws.length;

              tbodyHtml += `<tbody style="page-break-inside: avoid;">`;
              chunk.forEach((saw, cIdx) => {
                let volRow = `<tr>`;
                if (cIdx === 0) {
                  volRow += `<td rowspan="${chunk.length * 2}" class="left pl" style="background-color: #fefce8; vertical-align: middle;">${empName}</td>`;
                }
                volRow += `<td rowspan="2" class="left pl" style="vertical-align: middle;">${saw.saw_name}</td>`;
                expectedGrades.forEach(g => {
                  uniqueLengths.forEach(l => { volRow += `<td>${saw.grades[g].lengths[l] > 0 ? saw.grades[g].lengths[l].toFixed(4) : '0.0000'}</td>`; });
                  volRow += `<td class="bold bg-gray-light">${saw.grades[g].total > 0 ? saw.grades[g].total.toFixed(4) : '0.0000'}</td>`;
                });
                uniqueLengths.forEach(l => { volRow += `<td style="background-color: #eff6ff;">${saw.total_all_grades.lengths[l] > 0 ? saw.total_all_grades.lengths[l].toFixed(4) : '0.0000'}</td>`; });
                volRow += `<td class="bold" style="background-color: #dbeafe;">${saw.total_all_grades.total > 0 ? saw.total_all_grades.total.toFixed(4) : '0.0000'}</td></tr>`;

                let pctRow = `<tr class="text-gray text-xs">`;
                expectedGrades.forEach(g => {
                  uniqueLengths.forEach(l => { pctRow += `<td>${saw.grades[g].pcts[l] > 0 ? saw.grades[g].pcts[l].toFixed(2) + '%' : '0.00%'}</td>`; });
                  pctRow += `<td class="bold bg-gray-light">${saw.grades[g].pct_total > 0 ? saw.grades[g].pct_total.toFixed(2) + '%' : '0.00%'}</td>`;
                });
                uniqueLengths.forEach(l => { pctRow += `<td style="background-color: #eff6ff;">${saw.total_all_grades.pcts[l] > 0 ? saw.total_all_grades.pcts[l].toFixed(2) + '%' : '0.00%'}</td>`; });
                pctRow += `<td class="bold" style="background-color: #dbeafe;">${saw.total_all_grades.pct_total > 0 ? saw.total_all_grades.pct_total.toFixed(2) + '%' : '0.00%'}</td></tr>`;

                tbodyHtml += volRow + pctRow;
              });

              if (isLastChunk) {
                tbodyHtml += buildEmpSummaryRows();
              }
              tbodyHtml += `</tbody>`;
            }
          }

        } else {
          // Format 1
          tbodyHtml += `<tbody style="page-break-inside: avoid;">`;
          let volRow = `<tr><td rowspan="2" class="left pl" style="vertical-align: middle;">${empName}</td>`;
          let pctRow = `<tr class="text-gray text-xs">`;
          expectedGrades.forEach(g => {
            uniqueLengths.forEach(l => { 
              volRow += `<td>${emp.summary.grades[g].lengths[l] > 0 ? emp.summary.grades[g].lengths[l].toFixed(4) : '0.0000'}</td>`; 
              pctRow += `<td>${emp.summary.grades[g].pcts[l] > 0 ? emp.summary.grades[g].pcts[l].toFixed(2) + '%' : '0.00%'}</td>`;
            });
            volRow += `<td class="bold bg-gray-light">${emp.summary.grades[g].total > 0 ? emp.summary.grades[g].total.toFixed(4) : '0.0000'}</td>`;
            pctRow += `<td class="bold bg-gray-light">${emp.summary.grades[g].pct_total > 0 ? emp.summary.grades[g].pct_total.toFixed(2) + '%' : '0.00%'}</td>`;
          });
          uniqueLengths.forEach(l => { 
            volRow += `<td style="background-color: #eff6ff;">${emp.summary.total_all_grades.lengths[l] > 0 ? emp.summary.total_all_grades.lengths[l].toFixed(4) : '0.0000'}</td>`; 
            pctRow += `<td style="background-color: #eff6ff;">${emp.summary.total_all_grades.pcts[l] > 0 ? emp.summary.total_all_grades.pcts[l].toFixed(2) + '%' : '0.00%'}</td>`;
          });
          volRow += `<td class="bold" style="background-color: #dbeafe;">${emp.summary.total_all_grades.total > 0 ? emp.summary.total_all_grades.total.toFixed(4) : '0.0000'}</td></tr>`;
          pctRow += `<td class="bold" style="background-color: #dbeafe;">${emp.summary.total_all_grades.pct_total > 0 ? emp.summary.total_all_grades.pct_total.toFixed(2) + '%' : '0.00%'}</td></tr>`;

          tbodyHtml += volRow + pctRow + `</tbody>`;
        }
      });

      // Grand Total
      if (grandTotalMap) {
        tbodyHtml += `<tbody style="page-break-inside: avoid;">`;
        let gtVol = `<tr class="bold" style="background-color: #d1d5db; border-top: 2px solid #333;"><td colspan="${isFormat2 ? 2 : 1}" rowspan="2" class="center" style="vertical-align: middle;">รวมทั้งหมด</td>`;
        let gtPct = `<tr class="text-xs" style="background-color: #e5e7eb; border-bottom: 2px solid #333;">`;
        expectedGrades.forEach(g => {
          uniqueLengths.forEach(l => { 
            gtVol += `<td>${grandTotalMap[g].lengths[l] > 0 ? grandTotalMap[g].lengths[l].toFixed(4) : '0.0000'}</td>`; 
            gtPct += `<td class="text-gray">${grandTotalMap[g].pcts[l] > 0 ? grandTotalMap[g].pcts[l].toFixed(2) + '%' : '0.00%'}</td>`;
          });
          gtVol += `<td style="background-color: #9ca3af;">${grandTotalMap[g].total > 0 ? grandTotalMap[g].total.toFixed(4) : '0.0000'}</td>`;
          gtPct += `<td class="text-gray" style="background-color: #d1d5db;">${grandTotalMap[g].pct_total > 0 ? grandTotalMap[g].pct_total.toFixed(2) + '%' : '0.00%'}</td>`;
        });
        uniqueLengths.forEach(l => { 
          gtVol += `<td style="background-color: #bfdbfe;">${grandTotalMap['ALL'].lengths[l] > 0 ? grandTotalMap['ALL'].lengths[l].toFixed(4) : '0.0000'}</td>`; 
          gtPct += `<td class="text-gray" style="background-color: #dbeafe;">${grandTotalMap['ALL'].pcts[l] > 0 ? grandTotalMap['ALL'].pcts[l].toFixed(2) + '%' : '0.00%'}</td>`;
        });
        gtVol += `<td style="background-color: #93c5fd; color: #1e3a8a;">${grandTotalMap['ALL'].total > 0 ? grandTotalMap['ALL'].total.toFixed(4) : '0.0000'}</td></tr>`;
        gtPct += `<td class="text-gray" style="background-color: #bfdbfe;">${grandTotalMap['ALL'].pct_total > 0 ? grandTotalMap['ALL'].pct_total.toFixed(2) + '%' : '0.00%'}</td></tr>`;

        tbodyHtml += gtVol + gtPct + `</tbody>`;
      }

      // 💡 เพิ่มการตั้งค่า CSS page-break-inside: avoid; เพื่อบังคับไม่ให้เนื้อหาแต่ละชุดโดนหั่นกลางกระดาษ
      const htmlContent = `
        <html><head><style>
          @font-face { font-family: 'THSarabun'; src: url(data:font/truetype;charset=utf-8;base64,${fontBase64}) format('truetype'); }
          body { font-family: 'THSarabun', sans-serif; font-size: 11px; margin: 0; padding: 10px; }
          table { width: 100%; border-collapse: collapse; page-break-inside: auto; }
          tr { page-break-inside: avoid; page-break-after: auto; }
          thead { display: table-header-group; }
          tfoot { display: table-footer-group; }
          th, td { border: 1px solid #777; padding: 3px; text-align: right; }
          th { font-weight: bold; text-align: center; }
          .left { text-align: left; } .center { text-align: center; } .pl { padding-left: 6px; } 
          .bold { font-weight: bold; } .bg-gray-light { background-color: #f9fafb; }
          .text-gray { color: #0b0b0c; } .text-xs { font-size: 10px; }
        </style></head><body>
          <div style="text-align:center; margin-bottom:10px;">
            <h1 style="font-size:18px; margin:0;">บริษัท วู้ดเวอร์ค จำกัด (${esc(branch_name || '')})</h1>
            <h2 style="font-size:16px; margin:0; font-weight:normal;">รายงานสรุปผลงานนายม้า แยกตามความยาวไม้</h2>
            <p style="margin:0;">ตั้งแต่วันที่ ${esc(start_date)} ถึง ${esc(end_date)} | กลุ่มเกรดไม้: ${grade_group === 'AB_C' ? 'AB, C' : 'P, PP'}</p>
          </div>
          <table><thead>${theadHtml}</thead>${tbodyHtml}</table>
        </body></html>
      `;

      // ใช้ Global Browser เพื่อลดการบริโภคทรัพยากรของเซิร์ฟเวอร์
      const pdfBuffer = await renderPdf(htmlContent, { 
        format: 'Legal', 
        landscape: true, 
        printBackground: true, 
        // 💡 ปรับให้ Header ตารางโชว์ทุกหน้าอัตโนมัติด้วย display: table-header-group;
        displayHeaderFooter: false, 
        margin: { top: '15mm', bottom: '15mm', left: '10mm', right: '10mm' }
      }, req);

      res.setHeader('Content-Type', 'application/pdf');
      res.setHeader('Content-Disposition', 'inline; filename="sawer_length.pdf"');
      res.send(pdfBuffer);
    } catch (error) {
      console.error(error);
      res.status(500).json({ success: false, message: 'Error PDF' });
    }
  },

  getWetWoodCover: async (req, res) => {
    try {
      const { branch_id, start_date, end_date, wet_wood_type } = req.query;

      if (!branch_id || !start_date || !end_date) {
        return res.status(400).json({ success: false, message: 'ระบุพารามิเตอร์ไม่ครบถ้วน' });
      }

      const rows = await ReportModel.getWetWoodCoverReport({ branch_id, start_date, end_date, wet_wood_type });

      // จัดกลุ่มข้อมูลตาม ประเภท (ปกติ/พิเศษ) และ เกรดไม้
      const groupedData = {};
      
      rows.forEach(row => {
        const typeName = row.is_special ? 'พิเศษ' : 'ปกติ';
        const groupKey = `ไม้ ${row.grade || 'ไม่ระบุเกรด'} ${typeName}`;

        if (!groupedData[groupKey]) {
          groupedData[groupKey] = {
            groupName: groupKey,
            items: [],
            sumAmount: 0,
            sumVolumn: 0,
            sumNetWage: 0
          };
        }

        groupedData[groupKey].items.push(row);
        groupedData[groupKey].sumAmount += Number(row.amount);
        groupedData[groupKey].sumVolumn += Number(row.volumn);
        groupedData[groupKey].sumNetWage += Number(row.net_wage);
      });

      res.json({
        success: true,
        data: {
          header: {
            start_date,
            end_date,
            wet_wood_type: wet_wood_type || 'ทั้งหมด'
          },
          groups: Object.values(groupedData)
        }
      });
    } catch (error) {
      console.error('Report Error:', error);
      res.status(500).json({ success: false, message: 'เกิดข้อผิดพลาดในการดึงรายงานค่าแรงไม้เปียก' });
    }
  },

  getWetWoodCoverFormat2: async (req, res) => {
    try {
      const { branch_id, start_date, end_date, wet_wood_type } = req.query;

      if (!branch_id || !start_date || !end_date) {
        return res.status(400).json({ success: false, message: 'ระบุพารามิเตอร์ไม่ครบถ้วน' });
      }

      const rows = await ReportModel.getWetWoodCoverReportFormat2({ branch_id, start_date, end_date, wet_wood_type });
      const groupedData = {};
      
      rows.forEach(row => {
        const typeName = row.is_special ? 'พิเศษ' : 'ปกติ';
        const empName = row.employee_code ? `${row.employee_code} - ${row.employee_name}` : 'ไม่ระบุพนักงาน';
        
        // ตัดส่วนของวันที่ออกไป จัดกลุ่มแค่พนักงานและเกรดไม้
        const groupKey = `พนักงาน: ${empName} (ไม้ ${row.grade || 'ไม่ระบุเกรด'} ${typeName})`;

        if (!groupedData[groupKey]) {
          groupedData[groupKey] = {
            groupName: groupKey,
            items: [],
            sumAmount: 0,
            sumVolumn: 0,
            sumNetWage: 0
          };
        }

        groupedData[groupKey].items.push(row);
        groupedData[groupKey].sumAmount += Number(row.amount);
        groupedData[groupKey].sumVolumn += Number(row.volumn);
        groupedData[groupKey].sumNetWage += Number(row.net_wage);
      });

      res.json({
        success: true,
        data: {
          header: {
            start_date,
            end_date,
            wet_wood_type: wet_wood_type || 'ทั้งหมด'
          },
          groups: Object.values(groupedData)
        }
      });
    } catch (error) {
      console.error('Report Error Format 2:', error);
      res.status(500).json({ success: false, message: 'เกิดข้อผิดพลาดในการดึงรายงานค่าแรงไม้เปียกรูปแบบที่ 2' });
    }
  },

  // --- ฟังก์ชันช่วยเหลือ (Helper) สำหรับดึงข้อมูลรายงานค่าแรงไม้เปียก ---
  fetchWetWoodCoverDataHelper: async (branch_id, start_date, end_date, wet_wood_type, report_format) => {
    let rows;
    if (String(report_format) === '2') {
      rows = await ReportModel.getWetWoodCoverReportFormat2({ branch_id, start_date, end_date, wet_wood_type });
    } else {
      rows = await ReportModel.getWetWoodCoverReport({ branch_id, start_date, end_date, wet_wood_type });
    }

    const groupedData = {};
    let grandTotalAmount = 0;
    let grandTotalVolumn = 0;
    let grandTotalNetWage = 0;
    
    rows.forEach(row => {
      const typeName = row.is_special ? 'พิเศษ' : 'ปกติ';
      let groupKey;

      if (String(report_format) === '2') {
        const empName = row.employee_code ? `${row.employee_code} - ${row.employee_name}` : 'ไม่ระบุพนักงาน';
        groupKey = `พนักงาน: ${empName} (ไม้ ${row.grade || 'ไม่ระบุเกรด'} ${typeName})`;
      } else {
        groupKey = `ไม้ ${row.grade || 'ไม่ระบุเกรด'} ${typeName}`;
      }

      if (!groupedData[groupKey]) {
        groupedData[groupKey] = {
          groupName: groupKey,
          items: [],
          sumAmount: 0,
          sumVolumn: 0,
          sumNetWage: 0
        };
      }

      groupedData[groupKey].items.push(row);
      groupedData[groupKey].sumAmount += Number(row.amount);
      groupedData[groupKey].sumVolumn += Number(row.volumn);
      groupedData[groupKey].sumNetWage += Number(row.net_wage);

      grandTotalAmount += Number(row.amount);
      grandTotalVolumn += Number(row.volumn);
      grandTotalNetWage += Number(row.net_wage);
    });

    return { 
        groups: Object.values(groupedData), 
        grandTotal: { amount: grandTotalAmount, volumn: grandTotalVolumn, net_wage: grandTotalNetWage }
    };
  },

  // --- Export Excel ---
  exportWetWoodCoverExcel: async (req, res) => {
    try {
      const { branch_id, start_date, end_date, wet_wood_type, report_format, branch_name } = req.query;
      const { groups, grandTotal } = await reportController.fetchWetWoodCoverDataHelper(branch_id, start_date, end_date, wet_wood_type, report_format);

      const workbook = new ExcelJS.Workbook();
      const worksheet = workbook.addWorksheet('Report');

      worksheet.columns = [
        { key: 'col1', width: 30 },
        { key: 'col2', width: 15 },
        { key: 'col3', width: 15 },
        { key: 'col4', width: 20 }
      ];

      worksheet.addRow([branch_name || 'บริษัท วู้ดเวอร์ค จำกัด']).font = { bold: true, size: 14 };
      worksheet.addRow(['รายงานค่าแรงไม้เปียก ใบปะหน้า']).font = { bold: true, size: 12 };
      worksheet.addRow([`ตั้งแต่วันที่ ${start_date} ถึง ${end_date}`]);
      worksheet.addRow([`ประเภทไม้ : ${wet_wood_type || 'ทั้งหมด'}`]);
      worksheet.addRow([]);

      const headerRow = worksheet.addRow(['รหัสสินค้า', 'จำนวนท่อน', 'ปริมาตร(ลบฟ)', 'ค่าแรง']);
      headerRow.eachCell(cell => {
        cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFD9D9D9' } };
        cell.font = { bold: true };
        cell.alignment = { horizontal: 'center' };
        cell.border = { top: {style:'thin'}, left: {style:'thin'}, bottom: {style:'thin'}, right: {style:'thin'} };
      });

      groups.forEach(group => {
        const groupRow = worksheet.addRow([group.groupName]);
        groupRow.font = { bold: true };
        worksheet.mergeCells(`A${groupRow.number}:D${groupRow.number}`);

        group.items.forEach(item => {
          const row = worksheet.addRow([
            item.wood_code,
            Number(item.amount),
            Number(item.volumn),
            Number(item.net_wage)
          ]);
          row.getCell(2).numFmt = '#,##0';
          row.getCell(3).numFmt = '#,##0.0000';
          row.getCell(4).numFmt = '#,##0.00';
        });

        const sumRow = worksheet.addRow([
          `รวม ${group.groupName}`,
          group.sumAmount,
          group.sumVolumn,
          group.sumNetWage
        ]);
        sumRow.font = { bold: true, color: { argb: 'FF4B5563' } };
        sumRow.getCell(2).numFmt = '#,##0';
        sumRow.getCell(3).numFmt = '#,##0.0000';
        sumRow.getCell(4).numFmt = '#,##0.00';
        
        worksheet.addRow([]); 
      });

      if (grandTotal) {
        const gtRow = worksheet.addRow(['รวมทั้งหมด', grandTotal.amount, grandTotal.volumn, grandTotal.net_wage]);
        gtRow.font = { bold: true };
        gtRow.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFF3F4F6' } };
        gtRow.getCell(2).numFmt = '#,##0';
        gtRow.getCell(3).numFmt = '#,##0.0000';
        gtRow.getCell(4).numFmt = '#,##0.00';
      }

      res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
      res.setHeader('Content-Disposition', 'attachment; filename=wet_wood_cover.xlsx');
      appendExcelReportMeta(worksheet, await getReportMeta(req));
      await workbook.xlsx.write(res);
      res.end();
    } catch (error) {
      console.error(error);
      res.status(500).json({ success: false, message: 'Error Excel' });
    }
  },

  // --- Export PDF ---
  exportWetWoodCoverPDF: async (req, res) => {
    try {
      const { branch_id, start_date, end_date, wet_wood_type, report_format, branch_name } = req.query;
      const { groups, grandTotal } = await reportController.fetchWetWoodCoverDataHelper(branch_id, start_date, end_date, wet_wood_type, report_format);

      const fs = require('fs');
      const path = require('path');
      const fontPath = path.join(__dirname, '../assets/fonts/THSarabunNew.ttf');
      let fontBase64 = fs.existsSync(fontPath) ? readFontCached(fontPath) : '';

      let rowsHtml = '';
      groups.forEach(group => {
        rowsHtml += `<tr><td colspan="4" class="left pl bold" style="background-color: #f9fafb;">${group.groupName}</td></tr>`;
        
        group.items.forEach(item => {
          rowsHtml += `
            <tr>
              <td class="left pl" style="padding-left: 20px;">${item.wood_code}</td>
              <td>${Number(item.amount).toLocaleString()}</td>
              <td>${Number(item.volumn).toFixed(4)}</td>
              <td>${Number(item.net_wage).toLocaleString(undefined, {minimumFractionDigits: 2})}</td>
            </tr>`;
        });
        
        rowsHtml += `
          <tr class="bold text-gray border-b">
            <td class="left pl">รวม ${group.groupName}</td>
            <td>${group.sumAmount.toLocaleString()}</td>
            <td>${group.sumVolumn.toFixed(4)}</td>
            <td>${group.sumNetWage.toLocaleString(undefined, {minimumFractionDigits: 2})}</td>
          </tr>
          <tr><td colspan="4" style="border: none; padding: 5px;"></td></tr>
        `;
      });

      if (grandTotal) {
        rowsHtml += `
          <tr class="bold border-t" style="background-color: #f3f4f6; font-size: 14px;">
            <td class="left pl">รวมทั้งหมด</td>
            <td>${grandTotal.amount.toLocaleString()}</td>
            <td>${grandTotal.volumn.toFixed(4)}</td>
            <td>${grandTotal.net_wage.toLocaleString(undefined, {minimumFractionDigits: 2})}</td>
          </tr>
        `;
      }

      const htmlContent = `
        <html><head><style>
          @font-face { font-family: 'THSarabun'; src: url(data:font/truetype;charset=utf-8;base64,${fontBase64}) format('truetype'); }
          body { font-family: 'THSarabun', sans-serif; font-size: 14px; margin: 0; padding: 20px; }
          table { width: 100%; border-collapse: collapse; }
          th, td { border: 1px solid #777; padding: 5px; text-align: right; }
          th { font-weight: bold; text-align: center; background-color: #d1d5db; }
          .left { text-align: left; } .pl { padding-left: 10px; } .bold { font-weight: bold; }
          .text-gray { color: #4b5563; }
          .border-b { border-bottom: 2px dotted #9ca3af; } .border-t { border-top: 2px solid #333; }
        </style></head><body>
          <div style="text-align:center; margin-bottom:20px;">
            <h1 style="font-size:20px; margin:0;">บริษัท วู้ดเวอร์ค จำกัด (${esc(branch_name || '')})</h1>
            <h2 style="font-size:16px; margin:0; font-weight:normal;">รายงานค่าแรงไม้เปียก ใบปะหน้า</h2>
            <p style="margin:0;">ตั้งแต่วันที่ ${esc(start_date)} ถึง ${esc(end_date)}</p>
            <p style="margin:0;">ประเภทไม้: ${esc(wet_wood_type || 'ทั้งหมด')}</p>
          </div>
          <table>
            <thead><tr><th>รหัสสินค้า</th><th>จำนวนท่อน</th><th>ปริมาตร(ลบฟ)</th><th>ค่าแรง</th></tr></thead>
            <tbody>${rowsHtml}</tbody>
          </table>
          <div style="margin-top:60px; width:100%; display:flex; justify-content:space-around; text-align:center;">
            <div>........................................................<br/><br/>ผู้รายงาน</div>
            <div>........................................................<br/><br/>ผู้จัดการโรงงาน</div>
          </div>
        </body></html>
      `;

      const pdfBuffer = await renderPdf(htmlContent, { format: 'A4', printBackground: true, margin: { top: '10mm', bottom: '10mm', left: '10mm', right: '10mm' } }, req);

      res.setHeader('Content-Type', 'application/pdf');
      res.setHeader('Content-Disposition', 'inline; filename="wet_wood_cover.pdf"');
      res.send(pdfBuffer);
    } catch (error) {
      console.error(error);
      res.status(500).json({ success: false, message: 'Error PDF' });
    }
  },

  // ─── Controller สำหรับรายงานค่าแรงไม้แห้ง ───
  getDryWoodCover: async (req, res) => {
    try {
      const { branch_id, start_date, end_date, store_code } = req.query; // 💡 เพิ่ม store_code

      if (!branch_id || !start_date || !end_date) {
        return res.status(400).json({ success: false, message: 'ระบุพารามิเตอร์ไม่ครบถ้วน' });
      }

      const rows = await ReportModel.getDryWoodCoverReport({ branch_id, start_date, end_date, store_code }); // 💡 ส่ง store_code ให้ Model

      const groupedData = {};
      
      rows.forEach(row => {
        const typeName = row.is_special ? 'พิเศษ' : 'ปกติ';
        const groupKey = `ไม้ ${row.grade || 'ไม่ระบุเกรด'} ${typeName}`;

        if (!groupedData[groupKey]) {
          groupedData[groupKey] = {
            groupName: groupKey,
            items: [],
            sumAmount: 0,
            sumVolumn: 0,
            sumNetWage: 0
          };
        }

        groupedData[groupKey].items.push(row);
        groupedData[groupKey].sumAmount += Number(row.amount);
        groupedData[groupKey].sumVolumn += Number(row.volumn);
        groupedData[groupKey].sumNetWage += Number(row.net_wage);
      });

      res.json({
        success: true,
        data: {
          header: { start_date, end_date, store_code: store_code || '104%' }, // 💡 แนบกลับไปแสดงผล
          groups: Object.values(groupedData)
        }
      });
    } catch (error) {
      console.error('Report Error:', error);
      res.status(500).json({ success: false, message: 'เกิดข้อผิดพลาดในการดึงรายงานค่าแรงไม้แห้ง' });
    }
  },

  getDryWoodCoverFormat2: async (req, res) => {
    try {
      const { branch_id, start_date, end_date, store_code } = req.query; // 💡 เพิ่ม store_code

      if (!branch_id || !start_date || !end_date) {
        return res.status(400).json({ success: false, message: 'ระบุพารามิเตอร์ไม่ครบถ้วน' });
      }

      const rows = await ReportModel.getDryWoodCoverReportFormat2({ branch_id, start_date, end_date, store_code }); // 💡 ส่ง store_code ให้ Model
      const groupedData = {};
      
      rows.forEach(row => {
        const typeName = row.is_special ? 'พิเศษ' : 'ปกติ';
        const empName = row.employee_code ? `${row.employee_code} - ${row.employee_name}` : 'ไม่ระบุพนักงาน';
        const groupKey = `พนักงาน: ${empName} (ไม้ ${row.grade || 'ไม่ระบุเกรด'} ${typeName})`;

        if (!groupedData[groupKey]) {
          groupedData[groupKey] = {
            groupName: groupKey,
            items: [],
            sumAmount: 0,
            sumVolumn: 0,
            sumNetWage: 0
          };
        }

        groupedData[groupKey].items.push(row);
        groupedData[groupKey].sumAmount += Number(row.amount);
        groupedData[groupKey].sumVolumn += Number(row.volumn);
        groupedData[groupKey].sumNetWage += Number(row.net_wage);
      });

      res.json({
        success: true,
        data: {
          header: { start_date, end_date, store_code: store_code || '104%' }, // 💡 แนบกลับไปแสดงผล
          groups: Object.values(groupedData)
        }
      });
    } catch (error) {
      console.error('Report Error Format 2:', error);
      res.status(500).json({ success: false, message: 'เกิดข้อผิดพลาดในการดึงรายงานค่าแรงไม้แห้งรูปแบบที่ 2' });
    }
  },

  // --- ฟังก์ชันช่วยเหลือ (Helper) สำหรับรายงานค่าแรงไม้แห้ง ---
  fetchDryWoodCoverDataHelper: async (branch_id, start_date, end_date, store_code, report_format) => {
    let rows;
    if (String(report_format) === '2') {
      rows = await ReportModel.getDryWoodCoverReportFormat2({ branch_id, start_date, end_date, store_code });
    } else {
      rows = await ReportModel.getDryWoodCoverReport({ branch_id, start_date, end_date, store_code });
    }

    const groupedData = {};
    let grandTotalAmount = 0;
    let grandTotalVolumn = 0;
    let grandTotalNetWage = 0;
    
    rows.forEach(row => {
      const typeName = row.is_special ? 'พิเศษ' : 'ปกติ';
      let groupKey;

      if (String(report_format) === '2') {
        const empName = row.employee_code ? `${row.employee_code} - ${row.employee_name}` : 'ไม่ระบุพนักงาน';
        groupKey = `พนักงาน: ${empName} (ไม้ ${row.grade || 'ไม่ระบุเกรด'} ${typeName})`;
      } else {
        groupKey = `ไม้ ${row.grade || 'ไม่ระบุเกรด'} ${typeName}`;
      }

      if (!groupedData[groupKey]) {
        groupedData[groupKey] = {
          groupName: groupKey,
          items: [],
          sumAmount: 0,
          sumVolumn: 0,
          sumNetWage: 0
        };
      }

      groupedData[groupKey].items.push(row);
      groupedData[groupKey].sumAmount += Number(row.amount);
      groupedData[groupKey].sumVolumn += Number(row.volumn);
      groupedData[groupKey].sumNetWage += Number(row.net_wage);

      grandTotalAmount += Number(row.amount);
      grandTotalVolumn += Number(row.volumn);
      grandTotalNetWage += Number(row.net_wage);
    });

    return { 
        groups: Object.values(groupedData), 
        grandTotal: { amount: grandTotalAmount, volumn: grandTotalVolumn, net_wage: grandTotalNetWage }
    };
  },

  // --- Export Excel ไม้แห้ง ---
  exportDryWoodCoverExcel: async (req, res) => {
    try {
      const { branch_id, start_date, end_date, store_code, report_format, branch_name } = req.query;
      const { groups, grandTotal } = await reportController.fetchDryWoodCoverDataHelper(branch_id, start_date, end_date, store_code, report_format);

      const workbook = new ExcelJS.Workbook();
      const worksheet = workbook.addWorksheet('Report');

      worksheet.columns = [
        { key: 'col1', width: 30 },
        { key: 'col2', width: 15 },
        { key: 'col3', width: 15 },
        { key: 'col4', width: 20 }
      ];

      worksheet.addRow([branch_name || 'บริษัท วู้ดเวอร์ค จำกัด']).font = { bold: true, size: 14 };
      worksheet.addRow(['รายงานค่าแรงไม้แห้ง ใบปะหน้า']).font = { bold: true, size: 12 };
      worksheet.addRow([`ตั้งแต่วันที่ ${start_date} ถึง ${end_date}`]);
      worksheet.addRow([`รหัสสโตร์ : ${store_code || '104%'}`]);
      worksheet.addRow([]);

      const headerRow = worksheet.addRow(['รหัสสินค้า', 'จำนวนท่อน', 'ปริมาตร(ลบฟ)', 'ค่าแรง']);
      headerRow.eachCell(cell => {
        cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFD9D9D9' } };
        cell.font = { bold: true };
        cell.alignment = { horizontal: 'center' };
        cell.border = { top: {style:'thin'}, left: {style:'thin'}, bottom: {style:'thin'}, right: {style:'thin'} };
      });

      groups.forEach(group => {
        const groupRow = worksheet.addRow([group.groupName]);
        groupRow.font = { bold: true };
        worksheet.mergeCells(`A${groupRow.number}:D${groupRow.number}`);

        group.items.forEach(item => {
          const row = worksheet.addRow([
            item.wood_code,
            Number(item.amount),
            Number(item.volumn),
            Number(item.net_wage)
          ]);
          row.getCell(2).numFmt = '#,##0';
          row.getCell(3).numFmt = '#,##0.0000';
          row.getCell(4).numFmt = '#,##0.00';
        });

        const sumRow = worksheet.addRow([
          `รวม ${group.groupName}`,
          group.sumAmount,
          group.sumVolumn,
          group.sumNetWage
        ]);
        sumRow.font = { bold: true, color: { argb: 'FF4B5563' } };
        sumRow.getCell(2).numFmt = '#,##0';
        sumRow.getCell(3).numFmt = '#,##0.0000';
        sumRow.getCell(4).numFmt = '#,##0.00';
        
        worksheet.addRow([]); 
      });

      if (grandTotal) {
        const gtRow = worksheet.addRow(['รวมทั้งหมด', grandTotal.amount, grandTotal.volumn, grandTotal.net_wage]);
        gtRow.font = { bold: true };
        gtRow.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFFFEDD5' } }; // โทนสีส้มอ่อน
        gtRow.getCell(2).numFmt = '#,##0';
        gtRow.getCell(3).numFmt = '#,##0.0000';
        gtRow.getCell(4).numFmt = '#,##0.00';
      }

      res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
      res.setHeader('Content-Disposition', 'attachment; filename=dry_wood_cover.xlsx');
      appendExcelReportMeta(worksheet, await getReportMeta(req));
      await workbook.xlsx.write(res);
      res.end();
    } catch (error) {
      console.error(error);
      res.status(500).json({ success: false, message: 'Error Excel' });
    }
  },

  // --- Export PDF ไม้แห้ง ---
  exportDryWoodCoverPDF: async (req, res) => {
    try {
      const { branch_id, start_date, end_date, store_code, report_format, branch_name } = req.query;
      const { groups, grandTotal } = await reportController.fetchDryWoodCoverDataHelper(branch_id, start_date, end_date, store_code, report_format);

      const fs = require('fs');
      const path = require('path');
      const fontPath = path.join(__dirname, '../assets/fonts/THSarabunNew.ttf');
      let fontBase64 = fs.existsSync(fontPath) ? readFontCached(fontPath) : '';

      let rowsHtml = '';
      groups.forEach(group => {
        rowsHtml += `<tr><td colspan="4" class="left pl bold" style="background-color: #f9fafb;">${group.groupName}</td></tr>`;
        
        group.items.forEach(item => {
          rowsHtml += `
            <tr>
              <td class="left pl" style="padding-left: 20px;">${item.wood_code}</td>
              <td>${Number(item.amount).toLocaleString()}</td>
              <td>${Number(item.volumn).toFixed(4)}</td>
              <td>${Number(item.net_wage).toLocaleString(undefined, {minimumFractionDigits: 2})}</td>
            </tr>`;
        });
        
        rowsHtml += `
          <tr class="bold text-gray border-b">
            <td class="left pl">รวม ${group.groupName}</td>
            <td>${group.sumAmount.toLocaleString()}</td>
            <td>${group.sumVolumn.toFixed(4)}</td>
            <td style="color: #c2410c;">${group.sumNetWage.toLocaleString(undefined, {minimumFractionDigits: 2})}</td>
          </tr>
          <tr><td colspan="4" style="border: none; padding: 5px;"></td></tr>
        `;
      });

      if (grandTotal) {
        rowsHtml += `
          <tr class="bold border-t" style="background-color: #ffedd5; font-size: 14px;">
            <td class="left pl">รวมทั้งหมด</td>
            <td>${grandTotal.amount.toLocaleString()}</td>
            <td>${grandTotal.volumn.toFixed(4)}</td>
            <td style="color: #9a3412;">${grandTotal.net_wage.toLocaleString(undefined, {minimumFractionDigits: 2})}</td>
          </tr>
        `;
      }

      const htmlContent = `
        <html><head><style>
          @font-face { font-family: 'THSarabun'; src: url(data:font/truetype;charset=utf-8;base64,${fontBase64}) format('truetype'); }
          body { font-family: 'THSarabun', sans-serif; font-size: 14px; margin: 0; padding: 20px; }
          table { width: 100%; border-collapse: collapse; }
          th, td { border: 1px solid #777; padding: 5px; text-align: right; }
          th { font-weight: bold; text-align: center; background-color: #fff7ed; }
          .left { text-align: left; } .pl { padding-left: 10px; } .bold { font-weight: bold; }
          .text-gray { color: #4b5563; }
          .border-b { border-bottom: 2px dotted #9ca3af; } .border-t { border-top: 2px solid #333; }
        </style></head><body>
          <div style="text-align:center; margin-bottom:20px;">
            <h1 style="font-size:20px; margin:0;">บริษัท วู้ดเวอร์ค จำกัด (${esc(branch_name || '')})</h1>
            <h2 style="font-size:16px; margin:0; font-weight:normal;">รายงานค่าแรงไม้แห้ง ใบปะหน้า</h2>
            <p style="margin:0;">ตั้งแต่วันที่ ${esc(start_date)} ถึง ${esc(end_date)}</p>
            <p style="margin:0;">รหัสสโตร์: ${esc(store_code || '104%')}</p>
          </div>
          <table>
            <thead><tr><th>รหัสสินค้า</th><th>จำนวนท่อน</th><th>ปริมาตร(ลบฟ)</th><th>ค่าแรง</th></tr></thead>
            <tbody>${rowsHtml}</tbody>
          </table>
          <div style="margin-top:60px; width:100%; display:flex; justify-content:space-around; text-align:center;">
            <div>........................................................<br/><br/>ผู้รายงาน</div>
            <div>........................................................<br/><br/>ผู้จัดการโรงงาน</div>
          </div>
        </body></html>
      `;

      // 💡 ใช้ getBrowser แบบเดียวกับรายงานอื่นเพื่อไม่ให้กิน RAM[cite: 7]
      const pdfBuffer = await renderPdf(htmlContent, { format: 'A4', printBackground: true, margin: { top: '10mm', bottom: '10mm', left: '10mm', right: '10mm' } }, req);

      res.setHeader('Content-Type', 'application/pdf');
      res.setHeader('Content-Disposition', 'inline; filename="dry_wood_cover.pdf"');
      res.send(pdfBuffer);
    } catch (error) {
      console.error(error);
      res.status(500).json({ success: false, message: 'Error PDF' });
    }
  },

  // ─── รายงานสรุปค่าแรงจัดเรียงไม้เปียก แยกรายคน ───
  getWetWoodPerformance: async (req, res) => {
    try {
      const { branch_id, start_date, end_date, store_code } = req.query;

      if (!branch_id || !start_date || !end_date) {
        return res.status(400).json({ success: false, message: 'ระบุพารามิเตอร์ไม่ครบถ้วน' });
      }

      const result = await fetchWetWoodPerfDataHelper(branch_id, start_date, end_date, store_code);

      res.json({
        success: true,
        data: result.formattedData,
        grandTotal: result.grandTotal,
        expectedColumns: result.expectedColumns,
        header: {
          start_date,
          end_date,
          store_code: store_code || '21/00 - 21/99'
        }
      });
    } catch (error) {
      console.error('Report Error:', error);
      res.status(500).json({ success: false, message: 'เกิดข้อผิดพลาดในการดึงรายงานสรุปค่าแรงจัดเรียงไม้เปียก' });
    }
  },

  // --- Export Excel สรุปค่าแรงจัดเรียงไม้เปียก แยกรายคน ---
  exportWetWoodPerfExcel: async (req, res) => {
    try {
      const { branch_id, start_date, end_date, store_code, branch_name } = req.query;
      const { formattedData, grandTotal, expectedColumns } = await fetchWetWoodPerfDataHelper(branch_id, start_date, end_date, store_code);

      const workbook = new ExcelJS.Workbook();
      const worksheet = workbook.addWorksheet('Wet Wood Perf');

      // หัวกระดาษ
      worksheet.addRow([branch_name || 'บริษัท วู้ดเวอร์ค จำกัด']).font = { bold: true, size: 14 };
      worksheet.addRow(['รายงานสรุปค่าแรงเรียงไม้ แยกรายคน']).font = { bold: true, size: 12 };
      worksheet.addRow([`ตั้งแต่วันที่ ${start_date} ถึง ${end_date}`]);
      worksheet.addRow([`รหัสสโตร์ : ${store_code || '21/00 - 21/99'}`]);
      worksheet.addRow([]);

      // ─── สร้าง Header ตาราง 2 ชั้น ───
      const header1 = ['รหัส', 'ชื่อพนักงาน'];
      expectedColumns.forEach(col => {
        header1.push(`ไม้แปรรูปอบแห้ง ${col.grade}${col.is_special ? ' (พิเศษ)' : ''}`);
        header1.push(''); // ช่องว่างสำหรับการ Merge
      });
      header1.push('รวม');
      header1.push('');

      const h1Row = worksheet.addRow(header1);
      h1Row.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFF3F4F6' } };
      h1Row.font = { bold: true };
      h1Row.alignment = { horizontal: 'center', vertical: 'middle' };

      const header2 = ['', ''];
      expectedColumns.forEach(() => {
        header2.push('ปริมาตร', 'จำนวนเงิน');
      });
      header2.push('ปริมาตร', 'จำนวนเงิน');

      const h2Row = worksheet.addRow(header2);
      h2Row.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFF9FAFB' } };
      h2Row.font = { bold: true };
      h2Row.alignment = { horizontal: 'center', vertical: 'middle' };

      // สั่ง Merge Cells ให้ Header
      const startRow = h1Row.number;
      worksheet.mergeCells(startRow, 1, startRow + 1, 1); // รหัส
      worksheet.mergeCells(startRow, 2, startRow + 1, 2); // ชื่อ
      
      let colIdx = 3;
      expectedColumns.forEach(() => {
        worksheet.mergeCells(startRow, colIdx, startRow, colIdx + 1);
        colIdx += 2;
      });
      worksheet.mergeCells(startRow, colIdx, startRow, colIdx + 1); // รวม

      // กำหนดความกว้างคอลัมน์
      worksheet.getColumn(1).width = 15;
      worksheet.getColumn(2).width = 25;
      for(let i = 3; i <= colIdx + 1; i++) worksheet.getColumn(i).width = 12;

      // ─── ใส่ข้อมูล (Data) ───
      formattedData.forEach(emp => {
        const rowData = [emp.employee_code, emp.employee_name];
        
        expectedColumns.forEach(col => {
          const colKey = `${col.grade}_${col.is_special ? 'spc' : 'norm'}`;
          const cell = emp.grades[colKey];
          rowData.push(cell ? Number(cell.volumn) : null);
          rowData.push(cell ? Number(cell.net_wage) : null);
        });

        rowData.push(Number(emp.total_volumn));
        rowData.push(Number(emp.total_net_wage));

        const dRow = worksheet.addRow(rowData);
        
        // Format ตัวเลข
        for(let i = 3; i <= rowData.length; i += 2) dRow.getCell(i).numFmt = '#,##0.0000';
        for(let i = 4; i <= rowData.length; i += 2) dRow.getCell(i).numFmt = '#,##0.00';
      });

      // ─── ใส่ข้อมูล Grand Total ───
      if (grandTotal) {
        const gtRowData = ['รวมทั้งหมด', ''];
        expectedColumns.forEach(col => {
          const colKey = `${col.grade}_${col.is_special ? 'spc' : 'norm'}`;
          const cell = grandTotal[colKey];
          gtRowData.push(cell ? Number(cell.volumn) : null);
          gtRowData.push(cell ? Number(cell.net_wage) : null);
        });
        gtRowData.push(Number(grandTotal.total_volumn));
        gtRowData.push(Number(grandTotal.total_net_wage));

        const gtRow = worksheet.addRow(gtRowData);
        gtRow.font = { bold: true };
        gtRow.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFE5E7EB' } };
        worksheet.mergeCells(`A${gtRow.number}:B${gtRow.number}`);
        gtRow.getCell(1).alignment = { horizontal: 'center' };

        for(let i = 3; i <= gtRowData.length; i += 2) gtRow.getCell(i).numFmt = '#,##0.0000';
        for(let i = 4; i <= gtRowData.length; i += 2) gtRow.getCell(i).numFmt = '#,##0.00';
      }

      // ตีเส้นขอบตาราง
      worksheet.eachRow({ includeEmpty: true }, row => {
        if(row.number >= startRow) {
          row.eachCell({ includeEmpty: true }, cell => {
            if (!cell.border) cell.border = { top: {style:'thin'}, left: {style:'thin'}, bottom: {style:'thin'}, right: {style:'thin'} };
          });
        }
      });

      res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
      res.setHeader('Content-Disposition', 'attachment; filename=wet_wood_perf.xlsx');
      appendExcelReportMeta(worksheet, await getReportMeta(req));
      await workbook.xlsx.write(res);
      res.end();
    } catch (error) {
      console.error(error);
      res.status(500).json({ success: false, message: 'Error Excel' });
    }
  },

  // --- Export PDF สรุปค่าแรงจัดเรียงไม้เปียก แยกรายคน ---
  exportWetWoodPerfPDF: async (req, res) => {
    try {
      const { branch_id, start_date, end_date, store_code, branch_name } = req.query;
      const { formattedData, grandTotal, expectedColumns } = await fetchWetWoodPerfDataHelper(branch_id, start_date, end_date, store_code);

      const fs = require('fs');
      const path = require('path');
      const fontPath = path.join(__dirname, '../assets/fonts/THSarabunNew.ttf');
      let fontBase64 = fs.existsSync(fontPath) ? readFontCached(fontPath) : '';

      // ─── สร้าง HTML ───
      const getColumnLabel = (col) => `ไม้แปรรูปอบแห้ง ${col.grade}${col.is_special ? '<br/>(พิเศษ)' : ''}`;

      let theadHtml = `
        <tr class="bg-gray">
          <th rowspan="2" style="width: 60px;">รหัส</th>
          <th rowspan="2" class="left pl" style="width: 150px;">ชื่อพนักงาน</th>
          ${expectedColumns.map(col => `<th colspan="2">${getColumnLabel(col)}</th>`).join('')}
          <th colspan="2" class="bg-teal-light text-teal">รวม</th>
        </tr>
        <tr class="bg-gray-light">
          ${expectedColumns.map(() => `<th>ปริมาตร</th><th>จำนวนเงิน</th>`).join('')}
          <th class="bg-teal-light text-teal">ปริมาตร</th><th class="bg-teal-light text-teal">จำนวนเงิน</th>
        </tr>
      `;

      let tbodyHtml = '';
      formattedData.forEach((emp) => {
        tbodyHtml += `<tr>
          <td class="center text-gray-dark">${emp.employee_code}</td>
          <td class="left pl">${emp.employee_name}</td>`;
        
        expectedColumns.forEach(col => {
          const colKey = `${col.grade}_${col.is_special ? 'spc' : 'norm'}`;
          const cellData = emp.grades[colKey];
          tbodyHtml += `
            <td>${cellData && cellData.volumn > 0 ? Number(cellData.volumn).toFixed(4) : ''}</td>
            <td class="text-gray-dark bold">${cellData && cellData.net_wage > 0 ? Number(cellData.net_wage).toLocaleString(undefined, {minimumFractionDigits: 2}) : ''}</td>
          `;
        });

        tbodyHtml += `
          <td class="bg-teal-lighter bold text-teal">${Number(emp.total_volumn).toFixed(4)}</td>
          <td class="bg-teal-lighter bold text-teal-dark">${Number(emp.total_net_wage).toLocaleString(undefined, {minimumFractionDigits: 2})}</td>
        </tr>`;
      });

      if (grandTotal) {
        tbodyHtml += `<tr class="bg-gray-mid bold border-t">
          <td colspan="2" class="center">รวมทั้งหมด</td>`;
        expectedColumns.forEach(col => {
          const colKey = `${col.grade}_${col.is_special ? 'spc' : 'norm'}`;
          const gtCell = grandTotal[colKey];
          tbodyHtml += `
            <td>${gtCell && gtCell.volumn > 0 ? Number(gtCell.volumn).toFixed(4) : ''}</td>
            <td class="text-gray-darker">${gtCell && gtCell.net_wage > 0 ? Number(gtCell.net_wage).toLocaleString(undefined, {minimumFractionDigits: 2}) : ''}</td>
          `;
        });
        tbodyHtml += `
          <td class="bg-teal-light text-teal-dark">${Number(grandTotal.total_volumn).toFixed(4)}</td>
          <td class="bg-teal-light text-teal-darker">${Number(grandTotal.total_net_wage).toLocaleString(undefined, {minimumFractionDigits: 2})}</td>
        </tr>`;
      }

      const htmlContent = `
        <html><head><style>
          @font-face { font-family: 'THSarabun'; src: url(data:font/truetype;charset=utf-8;base64,${fontBase64}) format('truetype'); }
          body { font-family: 'THSarabun', sans-serif; font-size: 13px; margin: 0; padding: 20px; }
          table { width: 100%; border-collapse: collapse; }
          th, td { border: 1px solid #9ca3af; padding: 4px; text-align: right; }
          th { font-weight: bold; text-align: center; }
          .left { text-align: left; } .center { text-align: center; } .pl { padding-left: 6px; } 
          .bold { font-weight: bold; }
          .bg-gray { background-color: #f3f4f6; } .bg-gray-light { background-color: #f9fafb; } .bg-gray-mid { background-color: #e5e7eb; }
          .bg-teal-light { background-color: #ccfbf1; } .bg-teal-lighter { background-color: #f0fdfa; }
          .text-teal { color: #0f766e; } .text-teal-dark { color: #115e59; } .text-teal-darker { color: #134e4a; }
          .text-gray-dark { color: #4b5563; } .text-gray-darker { color: #1f2937; }
          .border-t { border-top: 2px solid #4b5563; }
        </style></head><body>
          <div style="text-align:center; margin-bottom:15px;">
            <h1 style="font-size:20px; margin:0;">บริษัท วู้ดเวอร์ค จำกัด (${esc(branch_name || '')})</h1>
            <h2 style="font-size:16px; margin:0; font-weight:normal;">รายงานสรุปค่าแรงเรียงไม้ แยกรายคน (ไม้เปียก)</h2>
            <p style="margin:0;">ตั้งแต่วันที่ ${esc(start_date)} ถึง ${esc(end_date)}</p>
            <p style="margin:0;">รหัสสโตร์: ${esc(store_code || '21/00 - 21/99')}</p>
          </div>
          <table><thead>${theadHtml}</thead><tbody>${tbodyHtml}</tbody></table>
          <div style="margin-top:50px; width:100%; display:flex; justify-content:space-between; text-align:center; padding:0 50px;">
            <div style="width:30%; display:inline-block;">............................................<br/><br/>ผู้รายงาน</div>
            <div style="width:30%; display:inline-block;">............................................<br/><br/>ฝ่ายข้อมูลโรงงาน</div>
            <div style="width:30%; display:inline-block;">............................................<br/><br/>ผู้จัดการโรงงาน</div>
          </div>
        </body></html>
      `;

      // ใช้ Global Browser เพื่อลดการกิน RAM[cite: 12]
      const pdfBuffer = await renderPdf(htmlContent, { format: 'Legal', landscape: true, printBackground: true, margin: { top: '10mm', bottom: '10mm', left: '10mm', right: '10mm' } }, req);

      res.setHeader('Content-Type', 'application/pdf');
      res.setHeader('Content-Disposition', 'inline; filename="wet_wood_perf.pdf"');
      res.send(pdfBuffer);
    } catch (error) {
      console.error(error);
      res.status(500).json({ success: false, message: 'Error PDF' });
    }
  },
  
  // ─── รายงานสรุปค่าแรงจัดเรียงไม้แห้ง แยกรายคน ───
  getDryWoodPerformance: async (req, res) => {
    try {
      const { branch_id, start_date, end_date, store_code } = req.query;

      if (!branch_id || !start_date || !end_date) {
        return res.status(400).json({ success: false, message: 'ระบุพารามิเตอร์ไม่ครบถ้วน' });
      }

      const result = await fetchDryWoodPerfDataHelper(branch_id, start_date, end_date, store_code);

      // console.log(result.formattedData[0].row_no);

      res.json({
        success: true,
        data: result.formattedData,
        grandTotal: result.grandTotal,
        expectedColumns: result.expectedColumns,
        header: {
          start_date,
          end_date,
          store_code: store_code || '104%'
        }
      });
    } catch (error) {
      console.error('Report Error:', error);
      res.status(500).json({ success: false, message: 'เกิดข้อผิดพลาดในการดึงรายงานสรุปค่าแรงจัดเรียงไม้แห้ง' });
    }
  },

  // --- Export Excel สรุปค่าแรงจัดเรียงไม้แห้ง แยกรายคน ---
  exportDryWoodPerfExcel: async (req, res) => {
    try {
      const { branch_id, start_date, end_date, store_code, branch_name } = req.query;
      const { formattedData, grandTotal, expectedColumns } = await fetchDryWoodPerfDataHelper(branch_id, start_date, end_date, store_code);

      const workbook = new ExcelJS.Workbook();
      const worksheet = workbook.addWorksheet('Dry Wood Perf');

      worksheet.addRow([branch_name || 'บริษัท วู้ดเวอร์ค จำกัด']).font = { bold: true, size: 14 };
      worksheet.addRow(['รายงานสรุปค่าแรงเรียงไม้แห้ง แยกรายคน']).font = { bold: true, size: 12 };
      worksheet.addRow([`ตั้งแต่วันที่ ${start_date} ถึง ${end_date}`]);
      worksheet.addRow([`รหัสสโตร์ : ${store_code || '104/00 - 104/99'}`]);
      worksheet.addRow([]);

      const header1 = ['รหัส', 'ชื่อพนักงาน'];
      expectedColumns.forEach(col => {
        header1.push(`ไม้แปรรูปอบแห้ง ${col.grade}${col.is_special ? ' (พิเศษ)' : ''}`);
        header1.push(''); 
      });
      header1.push('รวม');
      header1.push('');

      const h1Row = worksheet.addRow(header1);
      h1Row.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFF3F4F6' } };
      h1Row.font = { bold: true };
      h1Row.alignment = { horizontal: 'center', vertical: 'middle' };

      const header2 = ['', ''];
      expectedColumns.forEach(() => {
        header2.push('ปริมาตร', 'จำนวนเงิน');
      });
      header2.push('ปริมาตร', 'จำนวนเงิน');

      const h2Row = worksheet.addRow(header2);
      h2Row.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFF9FAFB' } };
      h2Row.font = { bold: true };
      h2Row.alignment = { horizontal: 'center', vertical: 'middle' };

      const startRow = h1Row.number;
      worksheet.mergeCells(startRow, 1, startRow + 1, 1); 
      worksheet.mergeCells(startRow, 2, startRow + 1, 2); 
      
      let colIdx = 3;
      expectedColumns.forEach(() => {
        worksheet.mergeCells(startRow, colIdx, startRow, colIdx + 1);
        colIdx += 2;
      });
      worksheet.mergeCells(startRow, colIdx, startRow, colIdx + 1); 

      worksheet.getColumn(1).width = 15;
      worksheet.getColumn(2).width = 25;
      for(let i = 3; i <= colIdx + 1; i++) worksheet.getColumn(i).width = 12;

      formattedData.forEach(emp => {
        const rowData = [emp.employee_code, emp.employee_name];
        
        expectedColumns.forEach(col => {
          const colKey = `${col.grade}_${col.is_special ? 'spc' : 'norm'}`;
          const cell = emp.grades[colKey];
          rowData.push(cell ? Number(cell.volumn) : null);
          rowData.push(cell ? Number(cell.net_wage) : null);
        });

        rowData.push(Number(emp.total_volumn));
        rowData.push(Number(emp.total_net_wage));

        const dRow = worksheet.addRow(rowData);
        
        for(let i = 3; i <= rowData.length; i += 2) dRow.getCell(i).numFmt = '#,##0.0000';
        for(let i = 4; i <= rowData.length; i += 2) dRow.getCell(i).numFmt = '#,##0.00';
      });

      if (grandTotal) {
        const gtRowData = ['รวมทั้งหมด', ''];
        expectedColumns.forEach(col => {
          const colKey = `${col.grade}_${col.is_special ? 'spc' : 'norm'}`;
          const cell = grandTotal[colKey];
          gtRowData.push(cell ? Number(cell.volumn) : null);
          gtRowData.push(cell ? Number(cell.net_wage) : null);
        });
        gtRowData.push(Number(grandTotal.total_volumn));
        gtRowData.push(Number(grandTotal.total_net_wage));

        const gtRow = worksheet.addRow(gtRowData);
        gtRow.font = { bold: true };
        gtRow.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFFFEDD5' } }; 
        worksheet.mergeCells(`A${gtRow.number}:B${gtRow.number}`);
        gtRow.getCell(1).alignment = { horizontal: 'center' };

        for(let i = 3; i <= gtRowData.length; i += 2) gtRow.getCell(i).numFmt = '#,##0.0000';
        for(let i = 4; i <= gtRowData.length; i += 2) gtRow.getCell(i).numFmt = '#,##0.00';
      }

      worksheet.eachRow({ includeEmpty: true }, row => {
        if(row.number >= startRow) {
          row.eachCell({ includeEmpty: true }, cell => {
            if (!cell.border) cell.border = { top: {style:'thin'}, left: {style:'thin'}, bottom: {style:'thin'}, right: {style:'thin'} };
          });
        }
      });

      res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
      res.setHeader('Content-Disposition', 'attachment; filename=dry_wood_perf.xlsx');
      appendExcelReportMeta(worksheet, await getReportMeta(req));
      await workbook.xlsx.write(res);
      res.end();
    } catch (error) {
      console.error(error);
      res.status(500).json({ success: false, message: 'Error Excel' });
    }
  },

  // --- Export PDF สรุปค่าแรงจัดเรียงไม้แห้ง แยกรายคน ---
  exportDryWoodPerfPDF: async (req, res) => {
    try {
      const { branch_id, start_date, end_date, store_code, branch_name } = req.query;
      const { formattedData, grandTotal, expectedColumns } = await fetchDryWoodPerfDataHelper(branch_id, start_date, end_date, store_code);

      const fs = require('fs');
      const path = require('path');
      const fontPath = path.join(__dirname, '../assets/fonts/THSarabunNew.ttf');
      let fontBase64 = fs.existsSync(fontPath) ? readFontCached(fontPath) : '';

      const getColumnLabel = (col) => `ไม้แปรรูปอบแห้ง ${col.grade}${col.is_special ? '<br/>(พิเศษ)' : ''}`;

      let theadHtml = `
        <tr class="bg-gray">
          <th rowspan="2" style="width: 60px;">รหัส</th>
          <th rowspan="2" class="left pl" style="width: 150px;">ชื่อพนักงาน</th>
          ${expectedColumns.map(col => `<th colspan="2">${getColumnLabel(col)}</th>`).join('')}
          <th colspan="2" class="bg-orange-light text-orange">รวม</th>
        </tr>
        <tr class="bg-gray-light">
          ${expectedColumns.map(() => `<th>ปริมาตร</th><th>จำนวนเงิน</th>`).join('')}
          <th class="bg-orange-light text-orange">ปริมาตร</th><th class="bg-orange-light text-orange">จำนวนเงิน</th>
        </tr>
      `;

      let tbodyHtml = '';
      formattedData.forEach((emp) => {
        tbodyHtml += `<tr>
          <td class="center text-gray-dark">${emp.employee_code}</td>
          <td class="left pl">${emp.employee_name}</td>`;
        
        expectedColumns.forEach(col => {
          const colKey = `${col.grade}_${col.is_special ? 'spc' : 'norm'}`;
          const cellData = emp.grades[colKey];
          tbodyHtml += `
            <td>${cellData && cellData.volumn > 0 ? Number(cellData.volumn).toFixed(4) : ''}</td>
            <td class="text-gray-dark bold">${cellData && cellData.net_wage > 0 ? Number(cellData.net_wage).toLocaleString(undefined, {minimumFractionDigits: 2}) : ''}</td>
          `;
        });

        tbodyHtml += `
          <td class="bg-orange-lighter bold text-orange">${Number(emp.total_volumn).toFixed(4)}</td>
          <td class="bg-orange-lighter bold text-orange-dark">${Number(emp.total_net_wage).toLocaleString(undefined, {minimumFractionDigits: 2})}</td>
        </tr>`;
      });

      if (grandTotal) {
        tbodyHtml += `<tr class="bg-gray-mid bold border-t">
          <td colspan="2" class="center">รวมทั้งหมด</td>`;
        expectedColumns.forEach(col => {
          const colKey = `${col.grade}_${col.is_special ? 'spc' : 'norm'}`;
          const gtCell = grandTotal[colKey];
          tbodyHtml += `
            <td>${gtCell && gtCell.volumn > 0 ? Number(gtCell.volumn).toFixed(4) : ''}</td>
            <td class="text-gray-darker">${gtCell && gtCell.net_wage > 0 ? Number(gtCell.net_wage).toLocaleString(undefined, {minimumFractionDigits: 2}) : ''}</td>
          `;
        });
        tbodyHtml += `
          <td class="bg-orange-light text-orange-dark">${Number(grandTotal.total_volumn).toFixed(4)}</td>
          <td class="bg-orange-light text-orange-darker">${Number(grandTotal.total_net_wage).toLocaleString(undefined, {minimumFractionDigits: 2})}</td>
        </tr>`;
      }

      const htmlContent = `
        <html><head><style>
          @font-face { font-family: 'THSarabun'; src: url(data:font/truetype;charset=utf-8;base64,${fontBase64}) format('truetype'); }
          body { font-family: 'THSarabun', sans-serif; font-size: 13px; margin: 0; padding: 20px; }
          table { width: 100%; border-collapse: collapse; }
          th, td { border: 1px solid #9ca3af; padding: 4px; text-align: right; }
          th { font-weight: bold; text-align: center; }
          .left { text-align: left; } .center { text-align: center; } .pl { padding-left: 6px; } 
          .bold { font-weight: bold; }
          .bg-gray { background-color: #f3f4f6; } .bg-gray-light { background-color: #f9fafb; } .bg-gray-mid { background-color: #e5e7eb; }
          .bg-orange-light { background-color: #ffedd5; } .bg-orange-lighter { background-color: #fff7ed; }
          .text-orange { color: #c2410c; } .text-orange-dark { color: #9a3412; } .text-orange-darker { color: #7c2d12; }
          .text-gray-dark { color: #4b5563; } .text-gray-darker { color: #1f2937; }
          .border-t { border-top: 2px solid #4b5563; }
        </style></head><body>
          <div style="text-align:center; margin-bottom:15px;">
            <h1 style="font-size:20px; margin:0;">บริษัท วู้ดเวอร์ค จำกัด (${esc(branch_name || '')})</h1>
            <h2 style="font-size:16px; margin:0; font-weight:normal;">รายงานสรุปค่าแรงเรียงไม้ แยกรายคน (ไม้แห้ง)</h2>
            <p style="margin:0;">ตั้งแต่วันที่ ${esc(start_date)} ถึง ${esc(end_date)}</p>
            <p style="margin:0;">รหัสสโตร์: ${esc(store_code || '104/00 - 104/99')}</p>
          </div>
          <table><thead>${theadHtml}</thead><tbody>${tbodyHtml}</tbody></table>
          <div style="margin-top:50px; width:100%; display:flex; justify-content:space-between; text-align:center; padding:0 50px;">
            <div style="width:30%; display:inline-block;">............................................<br/><br/>ผู้รายงาน</div>
            <div style="width:30%; display:inline-block;">............................................<br/><br/>ฝ่ายข้อมูลโรงงาน</div>
            <div style="width:30%; display:inline-block;">............................................<br/><br/>ผู้จัดการโรงงาน</div>
          </div>
        </body></html>
      `;

      // ใช้ Global Browser เพื่อความรวดเร็วและป้องกันแรมเต็ม[cite: 12]
      const pdfBuffer = await renderPdf(htmlContent, { format: 'Legal', landscape: true, printBackground: true, margin: { top: '10mm', bottom: '10mm', left: '10mm', right: '10mm' } }, req);

      res.setHeader('Content-Type', 'application/pdf');
      res.setHeader('Content-Disposition', 'inline; filename="dry_wood_perf.pdf"');
      res.send(pdfBuffer);
    } catch (error) {
      console.error(error);
      res.status(500).json({ success: false, message: 'Error PDF' });
    }
  },
  
};

module.exports = reportController;