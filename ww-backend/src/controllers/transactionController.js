const { getMysqlConnection } = require('../config/mysqlDb');
const TransactionModel = require('../models/transactionModel');
const pool = require('../config/db');

const formatLocalDate = (date) => {
  if (!(date instanceof Date)) return date;
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
};

const parseLocalDate = (dateStr) => {
  const [year, month, day] = String(dateStr).slice(0, 10).split('-').map(Number);
  return new Date(year, month - 1, day);
};

// แบ่งช่วงวันที่ยาวๆ เป็นช่วงย่อย (ค่าเริ่มต้นช่วงละ 3 วัน) เพื่อให้ MySQL 5.6 ดึงข้อมูลได้เร็วและไม่กิน RAM
const splitDateRangeIntoChunks = (startDateStr, endDateStr, chunkDays = 3) => {
  const start = parseLocalDate(startDateStr);
  const end = parseLocalDate(endDateStr);
  if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime()) || start > end) {
    return [];
  }

  const chunks = [];
  const current = new Date(start);

  while (current <= end) {
    const chunkEnd = new Date(current);
    chunkEnd.setDate(chunkEnd.getDate() + chunkDays - 1);
    if (chunkEnd > end) {
      chunkEnd.setTime(end.getTime());
    }

    chunks.push({
      start_date: formatLocalDate(current),
      end_date: formatLocalDate(chunkEnd),
    });

    current.setDate(current.getDate() + chunkDays);
  }

  return chunks;
};

const getDefaultCronDateRange = (start_date, end_date) => {
  if (start_date && end_date) return { start_date, end_date };
  const today = new Date();
  const threeDaysAgo = new Date(today);
  threeDaysAgo.setDate(today.getDate() - 3);
  return {
    start_date: formatLocalDate(threeDaysAgo),
    end_date: formatLocalDate(today),
  };
};

// Helper กลางสำหรับ Cron Job ซิงค์ข้อมูลทุกสาขา
const runCronSyncAllBranches = async (
  { tag, label, getRateMap, getOldData, cleanupDeleted, mapRows, upsert },
  dateRange = {}
) => {
  const { start_date, end_date } = getDefaultCronDateRange(dateRange.start_date, dateRange.end_date);
  console.log(`[${tag}] ⏳ เริ่ม${label}ทุกสาขา (${start_date} ถึง ${end_date})`);

  const { rows: branches } = await pool.query('SELECT id, branch_name FROM branches ORDER BY id');
  const results = [];

  for (const branch of branches) {
    const branch_id = branch.id;
    try {
      const mysqlPool = await getMysqlConnection(branch_id);
      const rateMap = await getRateMap(branch_id);
      const oldData = await getOldData(mysqlPool, start_date, end_date);
      const activeIds = [...new Set(oldData.map(row => row.wood_size_amount_map_id))];

      await cleanupDeleted(branch_id, start_date, end_date, activeIds);

      if (oldData.length === 0) {
        console.log(`[${tag}] สาขา ${branch.branch_name} (${branch_id}): ไม่พบข้อมูล`);
        results.push({ branch_id, branch_name: branch.branch_name, total_synced: 0, status: 'no_data' });
        continue;
      }

      const insertValues = mapRows(oldData, rateMap, branch_id);
      const totalSynced = await upsert(insertValues);

      console.log(`[${tag}] ✅ สาขา ${branch.branch_name} (${branch_id}): ซิงค์ ${totalSynced} รายการ`);
      results.push({ branch_id, branch_name: branch.branch_name, total_synced: totalSynced, status: 'success' });
    } catch (error) {
      console.error(`[${tag}] ❌ สาขา ${branch.branch_name} (${branch_id}):`, error.message);
      results.push({ branch_id, branch_name: branch.branch_name, total_synced: 0, status: 'error', error: error.message });
    }
  }

  const totalAll = results.reduce((sum, r) => sum + r.total_synced, 0);
  console.log(`[${tag}] 🏁 ซิงค์ทุกสาขาเสร็จสิ้น รวม ${totalAll} รายการ`);
  return results;
};

const transactionController = {
  // ─── Cron Job: ซิงค์ไม้เลื่อยทุกสาขาอัตโนมัติ ───
  cronSyncSawWoods: (dateRange) => runCronSyncAllBranches({
    tag: 'Cron SawWood',
    label: 'ซิงค์ไม้เลื่อย',
    getRateMap: TransactionModel.getUnitPricesByBranch,
    getOldData: TransactionModel.getOldTransactions,
    cleanupDeleted: TransactionModel.cleanupDeletedTransactions,
    upsert: TransactionModel.upsertTransactions,
    mapRows: (oldData, priceMap, branch_id) => oldData.map(row => [
      row.wood_size_amount_map_id,
      row.barcode_id,
      formatLocalDate(row.produce_date),
      row.log_wood_type_id || null,
      row.log_wood_eval_size_id || null,
      row.ws_customer_id || null,
      row.transaction_type_id || null,
      row.saw_time_id || null,
      row.saw_name || null,
      row.wood_size_id || null,
      row.saw_wood_type_id || null,
      row.amount || 0,
      row.volumn || 0,
      priceMap.get(row.wood_size_id) || 0,
      branch_id,
      row.sawer_id || null,
    ]),
  }, dateRange),

  // ─── Cron Job: ซิงค์ไม้เปียกทุกสาขาอัตโนมัติ ───
  cronSyncWetWoods: (dateRange) => runCronSyncAllBranches({
    tag: 'Cron WetWood',
    label: 'ซิงค์ไม้เปียก',
    getRateMap: TransactionModel.getUnitWagesByBranch,
    getOldData: TransactionModel.getOldWetWoodTransactions,
    cleanupDeleted: TransactionModel.cleanupDeletedWetWoodTransactions,
    upsert: TransactionModel.upsertWetWoodTransactions,
    mapRows: (oldData, wageMap, branch_id) => {
      // กรองแถวที่ซ้ำซ้อนกันใน MySQL (ป้องกัน ON CONFLICT เออเร่อ)
      const uniqueDataMap = new Map();
      oldData.forEach(row => uniqueDataMap.set(row.wood_size_amount_map_id, row));
      return Array.from(uniqueDataMap.values()).map(row => [
        row.wood_size_amount_map_id,
        branch_id,
        row.barcode_id,
        formatLocalDate(row.produce_date),
        row.wood_size_id || null,
        row.wet_wood_type_id || null,
        row.sorter_id || null,
        row.ws_customer_id || null,
        row.amount || 0,
        row.volumn || 0,
        wageMap.get(row.wood_size_id) || 0,
      ]);
    },
  }, dateRange),

  // ─── Cron Job: ซิงค์ไม้แห้งทุกสาขาอัตโนมัติ ───
  cronSyncDryWoods: (dateRange) => runCronSyncAllBranches({
    tag: 'Cron DryWood',
    label: 'ซิงค์ไม้แห้ง',
    getRateMap: TransactionModel.getDryWagesByBranch,
    getOldData: TransactionModel.getOldDryWoodTransactions,
    cleanupDeleted: TransactionModel.cleanupDeletedDryWoodTransactions,
    upsert: TransactionModel.upsertDryWoodTransactions,
    mapRows: (oldData, wageMap, branch_id) => {
      // กรองแถวที่ซ้ำซ้อนกันใน MySQL (ป้องกัน ON CONFLICT เออเร่อ)
      const uniqueDataMap = new Map();
      oldData.forEach(row => uniqueDataMap.set(row.wood_size_amount_map_id, row));
      return Array.from(uniqueDataMap.values()).map(row => {
        // ตรรกะคิดค่าแรงไม้แห้ง: ถ้าเป็นสโตร์ 104/13 ใช้เรทตัดสั้น ไม่งั้นใช้เรทปกติ
        const rates = wageMap.get(row.wood_size_id) || { wage: 0, wage_cut: 0 };
        const unitWage = row.store_code === '104/13' ? rates.wage_cut : rates.wage;
        return [
          row.wood_size_amount_map_id,
          branch_id,
          row.barcode_id,
          formatLocalDate(row.produce_date),
          row.wood_size_id || null,
          row.wood_store_id || null,
          row.sorter_id || null,
          row.amount || 0,
          row.volumn || 0,
          unitWage,
        ];
      });
    },
  }, dateRange),

  syncSawWoods: async (req, res) => {
    const { branch_id, start_date, end_date } = req.body;

    // ตรวจสอบข้อมูลก่อน
    if (!branch_id || !start_date || !end_date) {
      return res.status(400).json({ success: false, message: 'กรุณาระบุสาขา และช่วงวันที่ให้ครบถ้วน' });
    }

    try {
      // 1. เชื่อมต่อ MySQL ของสาขานั้น
      const mysqlPool = await getMysqlConnection(branch_id);

      // 2. เรียก Model ดึงราคา Unit Price ปัจจุบันจาก Postgres มาเตรียมไว้ (เป็น Map)
      const priceMap = await TransactionModel.getUnitPricesByBranch(branch_id);

      // 3. แบ่งช่วงวันที่เป็นก้อนย่อย (ทีละ 3 วัน) เพื่อลดภาระ MySQL 5.6 กรณีดึงช่วงเวลายาว
      const dateChunks = splitDateRangeIntoChunks(start_date, end_date, 3);
      let totalSynced = 0;

      for (const chunk of dateChunks) {
        // 3.1 เรียก Model ดึงข้อมูลการนับไม้เลื่อยจาก MySQL เก่าเฉพาะช่วงวันที่ย่อย
        const oldData = await TransactionModel.getOldTransactions(mysqlPool, chunk.start_date, chunk.end_date);

        // 🌟 3.2 สกัดเฉพาะ ID ที่ยังมีอยู่จริงในระบบเก่า (ใช้ Set เพื่อตัด ID ที่ซ้ำกันออก)
        const activeIds = [...new Set(oldData.map(row => row.wood_size_amount_map_id))];

        // 🌟 3.3 สั่งเคลียร์ข้อมูลใน PostgreSQL ที่ถูกลบออกไปแล้วใน MySQL เฉพาะช่วงวันที่ย่อย
        await TransactionModel.cleanupDeletedTransactions(branch_id, chunk.start_date, chunk.end_date, activeIds);

        if (oldData.length === 0) {
          continue;
        }

        // 4. เอาข้อมูลสองฝั่งมาจับคู่ (Map) เตรียมพร้อมเข้า Postgres
        const insertValues = oldData.map(row => {
          const prodDate = formatLocalDate(row.produce_date);
          const unitPrice = priceMap.get(row.wood_size_id) || 0; // ถ้ารหัสตรงกัน ดึงราคามาใส่

          return [
            row.wood_size_amount_map_id,
            row.barcode_id,
            prodDate,
            row.log_wood_type_id || null,
            row.log_wood_eval_size_id || null,
            row.ws_customer_id || null,
            row.transaction_type_id || null,
            row.saw_time_id || null,
            row.saw_name || null,
            row.wood_size_id || null,
            row.saw_wood_type_id || null,
            row.amount || 0,
            row.volumn || 0,
            unitPrice,
            branch_id,
            row.sawer_id || null
          ];
        });

        // 5. เรียก Model เอาข้อมูลลงตาราง Transaction ด้วยเทคนิค N+1 Bulk Upsert
        totalSynced += await TransactionModel.upsertTransactions(insertValues);
      }

      if (totalSynced === 0) {
        return res.json({ success: true, message: 'ไม่พบข้อมูลในระบบเก่าสำหรับช่วงเวลานี้', total_synced: 0 });
      }

      res.json({ success: true, message: 'ซิงค์ข้อมูลสำเร็จ', total_synced: totalSynced });

    } catch (error) {
      console.error('Transaction Sync Error:', error);
      res.status(500).json({ success: false, message: 'เกิดข้อผิดพลาดในการนำเข้าข้อมูล' });
    }
  },

  getSawWoods: async (req, res) => {
    try {
      const result = await TransactionModel.getSawWoods(req.query);
      res.json({
        success: true,
        data: result.rows,
        pagination: {
          total: result.total,
          page: result.page,
          limit: result.limit,
          totalPages: result.totalPages
        }
      });
    } catch (error) {
      console.error('Fetch Saw Woods Error:', error);
      res.status(500).json({ success: false, message: 'เกิดข้อผิดพลาดในการดึงข้อมูล' });
    }
  },

  // เพิ่มต่อจาก getSawWoods: async (req, res) => { ... },
  
  // ─── สั่งประมวลผล Recalculate (Background Job) ───
  recalculatePrices: async (req, res) => {
    const { branch_id, produce_date } = req.body;
    const user_id = req.user.id;

    if (!branch_id || !produce_date) {
      return res.status(400).json({ success: false, message: 'กรุณาระบุสาขาและวันที่ผลิต' });
    }

    try {
      // 1. สร้างสถานะ "กำลังประมวลผล" ลง Database 
      const logId = await TransactionModel.createRecalLog(branch_id, produce_date, user_id);

      // 2. ⚡ ส่ง Response "สำเร็จ" กลับไปที่หน้าเว็บทันที เพื่อไม่ให้จอค้าง (Non-blocking)
      res.json({ success: true, message: 'สั่งคำนวณใหม่สำเร็จ ระบบกำลังประมวลผลอยู่เบื้องหลัง' });

      // 3. ปล่อยให้ฟังก์ชันนี้ทำงานของมันไปเบื้องหลัง
      setTimeout(async () => {
        try {
          const updatedCount = await TransactionModel.executeRecalculation(branch_id, produce_date);
          // ทำเสร็จก็อัปเดตสถานะเป็น Success
          await TransactionModel.updateRecalLog(logId, 'Success', updatedCount);
        } catch (bgError) {
          console.error('Background Recalculation Error:', bgError);
          // ถ้ามีพังระหว่างทาง ให้อัปเดตสถานะเป็น Error
          await TransactionModel.updateRecalLog(logId, 'Error', 0, bgError.message);
        }
      }, 0);

    } catch (error) {
      console.error('Trigger Recalculation Error:', error);
      res.status(500).json({ success: false, message: 'เกิดข้อผิดพลาดในการสั่งงาน' });
    }
  },

  // ─── ดึงประวัติการประมวลผล ───
  getRecalLogs: async (req, res) => {
    try {
      const logs = await TransactionModel.getRecalLogs(req.scope.branchId);
      res.json({ success: true, data: logs });
    } catch (error) {
      console.error('Get Recal Logs Error:', error);
      res.status(500).json({ success: false, message: 'ดึงข้อมูลประวัติไม่สำเร็จ' });
    }
  },

  // ─── ส่วนที่เพิ่มใหม่สำหรับ นำเข้าข้อมูลไม้เปียก ───
  syncWetWoods: async (req, res) => {
    const { branch_id, start_date, end_date } = req.body;

    if (!branch_id || !start_date || !end_date) {
      return res.status(400).json({ success: false, message: 'กรุณาระบุสาขา และช่วงวันที่ให้ครบถ้วน' });
    }

    try {
      // 1. เชื่อมต่อ MySQL ของสาขาที่ระบุ
      const mysqlPool = await getMysqlConnection(branch_id);

      // 2. ดึงค่าแรง (wage) ปัจจุบันจาก Postgres มาเตรียมไว้เพื่อคำนวณ
      const wageMap = await TransactionModel.getUnitWagesByBranch(branch_id);

      // 3. ดึงข้อมูลดิบจาก MySQL เก่า
      const oldData = await TransactionModel.getOldWetWoodTransactions(mysqlPool, start_date, end_date);

      // 3.1 สกัดเฉพาะ ID ที่ยังมีอยู่จริง เพื่อป้องกันข้อมูลค้าง
      const activeIds = [...new Set(oldData.map(row => row.wood_size_amount_map_id))];

      // 3.2 สั่งเคลียร์ข้อมูลที่ไม่มีแล้วในระบบเก่า
      await TransactionModel.cleanupDeletedWetWoodTransactions(branch_id, start_date, end_date, activeIds);

      if (oldData.length === 0) {
        return res.json({ success: true, message: 'ไม่พบข้อมูลไม้เปียกในระบบเก่าสำหรับช่วงเวลานี้', total_synced: 0 });
      }

      // 4. กรองแถวที่ซ้ำซ้อนกันใน MySQL (ป้องกัน ON CONFLICT เออเร่อ) และเตรียมข้อมูลใส่ Array
      const uniqueDataMap = new Map();
      oldData.forEach(row => {
        uniqueDataMap.set(row.wood_size_amount_map_id, row);
      });
      
      const insertValues = Array.from(uniqueDataMap.values()).map(row => {
        // จัดการวันที่ให้อยู่ในฟอร์แมต YYYY-MM-DD
        let prodDate = row.produce_date;
        if (prodDate instanceof Date) {
          const year = prodDate.getFullYear();
          const month = String(prodDate.getMonth() + 1).padStart(2, '0');
          const day = String(prodDate.getDate()).padStart(2, '0');
          prodDate = `${year}-${month}-${day}`;
        }
        
        const unitWage = wageMap.get(row.wood_size_id) || 0; 
        
        return [
          row.wood_size_amount_map_id,
          branch_id,
          row.barcode_id,
          prodDate,
          row.wood_size_id || null,
          row.wet_wood_type_id || null,
          row.sorter_id || null,
          row.ws_customer_id || null,
          row.amount || 0,
          row.volumn || 0,
          unitWage
        ];
      });

      // 5. นำเข้าข้อมูลลงตารางใหม่ (Bulk Upsert)
      const totalSynced = await TransactionModel.upsertWetWoodTransactions(insertValues);

      res.json({ success: true, message: 'ซิงค์ข้อมูลไม้เปียกสำเร็จ', total_synced: totalSynced });

    } catch (error) {
      console.error('Wet Wood Sync Error:', error);
      res.status(500).json({ success: false, message: 'เกิดข้อผิดพลาดในการนำเข้าข้อมูลไม้เปียก' });
    }
  },

  // ─── ส่วนที่เพิ่มใหม่สำหรับ นำเข้าข้อมูลไม้แห้ง ───
  syncDryWoods: async (req, res) => {
    const { branch_id, start_date, end_date } = req.body;

    if (!branch_id || !start_date || !end_date) {
      return res.status(400).json({ success: false, message: 'กรุณาระบุสาขา และช่วงวันที่ให้ครบถ้วน' });
    }

    try {
      const mysqlPool = await getMysqlConnection(branch_id);
      
      // ดึงเรทค่าแรงทั้ง 2 แบบจาก PostgreSQL ของสาขานั้น
      const wageMap = await TransactionModel.getDryWagesByBranch(branch_id);
      const oldData = await TransactionModel.getOldDryWoodTransactions(mysqlPool, start_date, end_date);

      const activeIds = [...new Set(oldData.map(row => row.wood_size_amount_map_id))];
      await TransactionModel.cleanupDeletedDryWoodTransactions(branch_id, start_date, end_date, activeIds);

      if (oldData.length === 0) {
        return res.json({ success: true, message: 'ไม่พบข้อมูลไม้แห้งในระบบเก่าสำหรับช่วงเวลานี้', total_synced: 0 });
      }

      const uniqueDataMap = new Map();
      oldData.forEach(row => uniqueDataMap.set(row.wood_size_amount_map_id, row));
      const uniqueOldData = Array.from(uniqueDataMap.values());

      const insertValues = uniqueOldData.map(row => {
        let prodDate = row.produce_date;
        if (prodDate instanceof Date) {
          prodDate = `${prodDate.getFullYear()}-${String(prodDate.getMonth() + 1).padStart(2, '0')}-${String(prodDate.getDate()).padStart(2, '0')}`;
        }
        
        // 💡 ตรรกะคิดค่าแรงไม้แห้ง: ถ้าเป็นสโตร์ 104/13 ใช้เรทตัดสั้น ไม่งั้นใช้เรทปกติ
        const rates = wageMap.get(row.wood_size_id) || { wage: 0, wage_cut: 0 };
        const unitWage = row.store_code === '104/13' ? rates.wage_cut : rates.wage;
        
        return [
          row.wood_size_amount_map_id,
          branch_id,
          row.barcode_id,
          prodDate,
          row.wood_size_id || null,
          row.wood_store_id || null,
          row.sorter_id || null,
          row.amount || 0,
          row.volumn || 0,
          unitWage
        ];
      });

      const totalSynced = await TransactionModel.upsertDryWoodTransactions(insertValues);
      res.json({ success: true, message: 'ซิงค์ข้อมูลไม้แห้งสำเร็จ', total_synced: totalSynced });

    } catch (error) {
      console.error('Dry Wood Sync Error:', error);
      res.status(500).json({ success: false, message: 'เกิดข้อผิดพลาดในการนำเข้าข้อมูลไม้แห้ง' });
    }
  },

  getWetWoods: async (req, res) => {
    try {
      const { branch_id, start_date, end_date } = req.query;

      if (!branch_id || !start_date || !end_date) {
        return res.status(400).json({ success: false, message: 'ระบุพารามิเตอร์ไม่ครบถ้วน' });
      }

      const result = await TransactionModel.getWetWoods(req.query);

      res.json({
        success: true,
        data: result.rows,
        grandTotal: result.grandTotal,
        pagination: {
          total: result.total,
          page: result.page,
          limit: result.limit,
          totalPages: result.totalPages
        }
      });
    } catch (error) {
      console.error('Fetch Wet Woods Error:', error);
      res.status(500).json({ success: false, message: 'เกิดข้อผิดพลาดในการดึงข้อมูลรายละเอียดไม้เปียก' });
    }
  },

  // ─── ส่วนที่เพิ่มใหม่: ดึงข้อมูลรายละเอียดไม้แห้ง ───
  getDryWoods: async (req, res) => {
    try {
      const { branch_id, start_date, end_date } = req.query;

      if (!branch_id || !start_date || !end_date) {
        return res.status(400).json({ success: false, message: 'ระบุพารามิเตอร์ไม่ครบถ้วน' });
      }

      // ดึงข้อมูลจาก Model
      const result = await TransactionModel.getDryWoods(req.query);

      res.json({
        success: true,
        data: result.rows,
        grandTotal: result.grandTotal,
        pagination: {
          total: result.total,
          page: result.page,
          limit: result.limit,
          totalPages: result.totalPages
        }
      });
    } catch (error) {
      console.error('Fetch Dry Woods Error:', error);
      res.status(500).json({ success: false, message: 'เกิดข้อผิดพลาดในการดึงข้อมูลรายละเอียดไม้แห้ง' });
    }
  },
};

module.exports = transactionController;
