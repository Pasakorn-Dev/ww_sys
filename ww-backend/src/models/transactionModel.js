const pool = require('../config/db');
const format = require('pg-format');

const TransactionModel = {
  // ─── 1. ดึงราคากลาง (unit_price) จาก PostgreSQL ของสาขานั้น ───
  getUnitPricesByBranch: async (branchId) => {
    const query = `
      SELECT old_id, unit_price 
      FROM master_wood_sizes 
      WHERE branch_id = $1 AND type_id = 1
    `;
    const { rows } = await pool.query(query, [branchId]);
    
    // สร้างเป็น Map เพื่อให้ตอนจับคู่ (Map) ใน Controller ทำได้เร็วมาก (O(1))
    const priceMap = new Map();
    rows.forEach(row => {
      priceMap.set(row.old_id, Number(row.unit_price) || 0);
    });
    return priceMap;
  },

  // ─── 2. ดึงข้อมูล Transaction จาก MySQL เก่า ───
  getOldTransactions: async (mysqlPool, startDate, endDate) => {
    const mysqlQuery = `
      SELECT 
        a.produce_date, a.log_wood_type_id, a.log_wood_eval_size_id, a.ws_customer_id, 
        a.transaction_type_id, a.saw_time_id, a.saw_name, bc.barcode_id, 
        wsam.id AS wood_size_amount_map_id, wsam.amount,
        round(((MID(wz.wood_code,6,1)+MID(wz.wood_code,7,1)/8)*(IF(MID(wz.wood_code,8,1)="A",10,IF(MID(wz.wood_code,8,1)="B",11,IF(MID(wz.wood_code,8,1)="C",12,IF(MID(wz.wood_code,8,1)="D",13,IF(MID(wz.wood_code,8,1)="E",14,IF(MID(wz.wood_code,8,1)="F",15,IF(MID(wz.wood_code,8,1)="G",16,IF(MID(wz.wood_code,8,1)="H",17,IF(MID(wz.wood_code,8,1)="I",18,IF(MID(wz.wood_code,8,1)="J",19,IF(MID(wz.wood_code,8,1)="K",20,MID(wz.wood_code,8,1))))))))))))+MID(wz.wood_code,9,1)/8)*(RIGHT(wz.wood_code,3)/100)*0.0228 * wsam.amount),5) as volumn,
        wz.id AS wood_size_id, wsam.saw_wood_type_id, a.sawer_id
      FROM (
        SELECT lwqc.*, rws.id as rws_id, rws.barcode_id, rws.produce_date, rws.sawer_id
        FROM (
          SELECT scale_date_time, log_wood_type_id, log_wood_eval_size_id, ws_customer_id, transaction_type_id, saw_time_id, saw_name
          FROM log_woodqc lwqc
          WHERE 1 = 1 AND scale_date_time >= ? AND scale_date_time <= ? AND weight <> 0
          GROUP BY scale_date_time, log_wood_type_id, log_wood_eval_size_id, ws_customer_id, transaction_type_id, saw_time_id, saw_name
        ) lwqc
        INNER JOIN (
          SELECT rws.id, rws.barcode_id, rws.saw_table_id, date(rws.produce_date) as produce_date, isws.code, rws.saw_time_id ,i.sawer_id
          FROM raw_wood_source rws 
          LEFT JOIN interface_saw_worker_set isws ON isws.id = rws.interfaced_worker_set_id
        LEFT join interface_saw_worker_set_interface_saw_worker ri on ri.interface_saw_worker_set_workers_id=isws.id
        LEFT join interface_saw_worker i on i.id = ri.interface_saw_worker_id
          WHERE rws.produce_date >= ? AND rws.produce_date <= ? AND i.position_id = 1
        ) rws ON 1=1 
          AND date(rws.produce_date) = date(lwqc.scale_date_time) 
          AND rws.code = lwqc.saw_name 
          AND lwqc.saw_time_id = rws.saw_time_id
      ) a
      INNER JOIN barcode bc ON bc.id = a.barcode_id
      INNER JOIN mobile_raw_wood_data mrwd ON mrwd.raw_wood_source_id = a.rws_id
      INNER JOIN mobile_raw_wood_data_wood_size_amount_map mrwdwsam ON mrwdwsam.mobile_raw_wood_data_amount_map_id = mrwd.id
      INNER JOIN wood_size_amount_map wsam ON wsam.id = mrwdwsam.wood_size_amount_map_id
      INNER JOIN wood_size wz ON wz.id = wsam.wood_size_id
      WHERE wsam.amount <> 0
      GROUP BY wsam.id
    `;
    const [oldData] = await mysqlPool.query(mysqlQuery, [startDate, endDate, startDate, endDate]);
    return oldData;
  },

  // ─── 3. อัปเดตข้อมูลแบบ Bulk ลง PostgreSQL ───
  upsertTransactions: async (insertValues) => {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      
      const chunkSize = 3000; // แบ่งเป็นก้อน ก้อนละ 3,000 แถว
      let totalSynced = 0;

      for (let i = 0; i < insertValues.length; i += chunkSize) {
        const chunk = insertValues.slice(i, i + chunkSize);
        
        const upsertQuery = format(`
          INSERT INTO transaction_saw_woods (
            wood_size_amount_map_id, barcode_id, produce_date, log_wood_type_id, log_wood_eval_size_id, 
            ws_customer_id, transaction_type_id, saw_time_id, saw_name, wood_size_id, saw_wood_type_id, 
            amount, volumn, unit_price, branch_id , sawer_id
          ) 
          VALUES %L 
          ON CONFLICT (branch_id ,wood_size_amount_map_id) 
          DO UPDATE SET 
            barcode_id = EXCLUDED.barcode_id,
            produce_date = EXCLUDED.produce_date,
            log_wood_type_id = EXCLUDED.log_wood_type_id,
            log_wood_eval_size_id = EXCLUDED.log_wood_eval_size_id,
            ws_customer_id = EXCLUDED.ws_customer_id,
            transaction_type_id = EXCLUDED.transaction_type_id,
            saw_time_id = EXCLUDED.saw_time_id,
            saw_name = EXCLUDED.saw_name,
            wood_size_id = EXCLUDED.wood_size_id,
            saw_wood_type_id = EXCLUDED.saw_wood_type_id,
            amount = EXCLUDED.amount,
            volumn = EXCLUDED.volumn,
            unit_price = EXCLUDED.unit_price,
            sawer_id = EXCLUDED.sawer_id
        `, chunk);

        await client.query(upsertQuery);
        totalSynced += chunk.length;
      }

      await client.query('COMMIT');
      return totalSynced;
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  },

  // ─── 4. ลบข้อมูลที่ไม่มีในระบบเก่า (ถูกลบทิ้งไปแล้ว) ───
  cleanupDeletedTransactions: async (branchId, startDate, endDate, activeIds) => {
    let query;
    let params;

    // ถ้ายังมีข้อมูลหลงเหลืออยู่ในระบบเก่า ให้ลบเฉพาะตัวที่ ID ไม่อยู่ใน List นี้
    if (activeIds && activeIds.length > 0) {
      query = `
        DELETE FROM transaction_saw_woods
        WHERE branch_id = $1
          AND produce_date BETWEEN $2 AND $3
          AND wood_size_amount_map_id != ALL($4::bigint[])
      `;
      params = [branchId, startDate, endDate, activeIds];
    } else {
      // ถ้าไม่มีข้อมูลในระบบเก่าเลย (ถูกลบเกลี้ยง) ให้ลบ Transaction ของช่วงเวลานั้นออกทั้งหมด
      query = `
        DELETE FROM transaction_saw_woods
        WHERE branch_id = $1
          AND produce_date BETWEEN $2 AND $3
      `;
      params = [branchId, startDate, endDate];
    }

    await pool.query(query, params);
  },
  // ─── 4. ดึงข้อมูลนับไม้เลื่อย พร้อมตัวกรองและแบ่งหน้า ───
  getSawWoods: async (filters) => {
    const {
      branch_id, start_date, end_date,
      transaction_type_id, log_wood_type_id, log_wood_eval_size_id,
      ws_customer_id, saw_time_id, saw_wood_types_code, barcode_id,
      page, limit
    } = filters;

    const fromAndJoins = `
      FROM transaction_saw_woods t
      LEFT JOIN master_log_wood_types lwt
        ON t.branch_id = lwt.branch_id AND t.log_wood_type_id = lwt.old_id
      LEFT JOIN master_log_wood_eval_sizes lwes
        ON t.branch_id = lwes.branch_id AND t.log_wood_eval_size_id = lwes.old_id
      LEFT JOIN master_truck_companies tc
        ON t.branch_id = tc.branch_id AND t.ws_customer_id = tc.old_id
      LEFT JOIN master_transaction_types tt
        ON t.branch_id = tt.branch_id AND t.transaction_type_id = tt.old_id
      LEFT JOIN master_saw_times st
        ON t.branch_id = st.branch_id AND t.saw_time_id = st.old_id
      LEFT JOIN master_wood_sizes ws
        ON t.branch_id = ws.branch_id AND t.wood_size_id = ws.old_id
      LEFT JOIN master_saw_wood_types swt
        ON t.branch_id = swt.branch_id AND t.saw_wood_type_id = swt.old_id
      LEFT JOIN branches b
        ON t.branch_id = b.id
      WHERE 1=1
    `;

    let where = '';
    const params = [];
    let paramIndex = 1;

    // เงื่อนไขหลัก
    if (branch_id) { where += ` AND t.branch_id = $${paramIndex++}`; params.push(branch_id); }
    if (start_date && end_date) {
      where += ` AND t.produce_date::date BETWEEN $${paramIndex++}::date AND $${paramIndex++}::date`;
      params.push(start_date, end_date);
    }

    // เงื่อนไขเสริม
    if (transaction_type_id) { where += ` AND t.transaction_type_id = $${paramIndex++}`; params.push(transaction_type_id); }
    if (log_wood_type_id) { where += ` AND t.log_wood_type_id = $${paramIndex++}`; params.push(log_wood_type_id); }
    if (log_wood_eval_size_id) { where += ` AND t.log_wood_eval_size_id = $${paramIndex++}`; params.push(log_wood_eval_size_id); }
    if (ws_customer_id) { where += ` AND t.ws_customer_id = $${paramIndex++}`; params.push(ws_customer_id); }
    if (saw_time_id) { where += ` AND t.saw_time_id = $${paramIndex++}`; params.push(saw_time_id); }
    if (saw_wood_types_code) { where += ` AND swt.code ILIKE $${paramIndex++}`; params.push(`%${saw_wood_types_code}%`); }

    // สำหรับดึงรายละเอียดตาม Barcode
    if (barcode_id) { where += ` AND t.barcode_id = $${paramIndex++}`; params.push(barcode_id); }

    const selectColumns = `
      SELECT
        t.id,
        t.branch_id,
        t.produce_date,
        b.branch_code,
        t.barcode_id,
        ws.wood_code,
        ws.grade,
        t.amount,
        t.volumn,
        t.net_price,

        tt.id as transaction_types_id,
        tt.name as transaction_types_name,

        lwt.id as log_wood_types_id,
        lwt.name as log_wood_types_name,

        lwes.id as log_wood_eval_sizes_id,
        lwes.name as log_wood_eval_sizes_name,

        tc.id as truck_companies_id,
        tc.code as truck_companies_code,
        tc.name as truck_companies_name,

        st.id as saw_time_id,
        st.time_name as saw_time_name,

        swt.id as saw_wood_types_id,
        swt.name as saw_wood_types_name,
        swt.code as saw_wood_types_code
    `;

    // กรณีดูรายละเอียดตาม barcode_id (ไม่ต้องแบ่งหน้า)
    if (barcode_id && !page) {
      const detailQuery = `
        ${selectColumns}
        ${fromAndJoins}
        ${where}
        ORDER BY t.produce_date DESC, t.barcode_id ASC
      `;
      const { rows } = await pool.query(detailQuery, params);
      return {
        rows,
        total: rows.length,
        page: 1,
        limit: rows.length || 20,
        totalPages: 1
      };
    }

    const safePage = Math.max(1, parseInt(page, 10) || 1);
    const safeLimit = Math.min(100, Math.max(1, parseInt(limit, 10) || 20));
    const offset = (safePage - 1) * safeLimit;

    const countQuery = `SELECT COUNT(*)::int AS total ${fromAndJoins} ${where}`;
    const dataQuery = `
      ${selectColumns}
      ${fromAndJoins}
      ${where}
      ORDER BY t.produce_date DESC, t.barcode_id ASC, t.id DESC
      LIMIT $${paramIndex} OFFSET $${paramIndex + 1}
    `;

    const [countRes, dataRes] = await Promise.all([
      pool.query(countQuery, params),
      pool.query(dataQuery, [...params, safeLimit, offset])
    ]);

    const total = countRes.rows[0]?.total || 0;
    return {
      rows: dataRes.rows,
      total,
      page: safePage,
      limit: safeLimit,
      totalPages: Math.max(1, Math.ceil(total / safeLimit))
    };
  },

  // ==========================================
  // ส่วนคำนวณราคาขายใหม่ (Recalculation)
  // ==========================================

  // 1. สร้าง Log ว่าเริ่มทำงาน (สถานะ Processing)
  createRecalLog: async (branch_id, produce_date, user_id) => {
    const query = `
      INSERT INTO recal_logs (branch_id, produce_date, status, created_by)
      VALUES ($1, $2, 'Processing', $3) RETURNING id;
    `;
    const { rows } = await pool.query(query, [branch_id, produce_date, user_id]);
    return rows[0].id;
  },

  // 2. อัปเดต Log เมื่อเสร็จสิ้น (Success / Error)
  updateRecalLog: async (id, status, total_updated, error_message = null) => {
    const query = `
      UPDATE recal_logs 
      SET status = $1, total_updated = $2, error_message = $3, updated_at = CURRENT_TIMESTAMP
      WHERE id = $4;
    `;
    await pool.query(query, [status, total_updated, error_message, id]);
  },

  // 3. ดึงประวัติการทำงานมาแสดงในตาราง
  getRecalLogs: async (branch_id) => {
    let query = `
      SELECT r.*, b.branch_name, u.fullname as created_by_name
      FROM recal_logs r
      LEFT JOIN branches b ON r.branch_id = b.id
      LEFT JOIN users u ON r.created_by = u.id
    `;
    const params = [];
    // หากมีการระบุสาขา ให้กรองเฉพาะสาขานั้น
    if (branch_id) {
       query += ` WHERE r.branch_id = $1 `;
       params.push(branch_id);
    }
    query += ` ORDER BY r.created_at DESC LIMIT 50;`;
    const { rows } = await pool.query(query, params);
    return rows;
  },

  // 4. คำสั่ง SQL อัปเดตราคาใหม่ 
  executeRecalculation: async (branch_id, produce_date) => {
    const query = `
      UPDATE transaction_saw_woods tsw
      SET unit_price = ws.unit_price
      FROM master_wood_sizes ws
      WHERE tsw.wood_size_id = ws.old_id 
        AND tsw.branch_id = ws.branch_id
        AND tsw.branch_id = $1 
        AND tsw.produce_date::DATE = $2::DATE
    `;
    
    // 💡 แก้ไข: รับเป็น result เต็มๆ แทนการดึงเฉพาะ { rows }
    const result = await pool.query(query, [branch_id, produce_date]);
    
    // 💡 แก้ไข: ใช้ result.rowCount ในการส่งกลับจำนวนแถวที่ถูกอัปเดตจริงๆ
    return result.rowCount; 
  },

  // ==========================================
  // ─── ส่วนที่เพิ่มใหม่สำหรับ นำเข้าข้อมูลไม้เปียก ───
  // ==========================================

  // 1. ดึงค่าแรง (wage) จาก PostgreSQL ของสาขานั้น
  getUnitWagesByBranch: async (branchId) => {
    const query = `
      SELECT old_id, wage 
      FROM master_wood_sizes 
      WHERE branch_id = $1
    `;
    const { rows } = await pool.query(query, [branchId]);
    
    const wageMap = new Map();
    rows.forEach(row => {
      wageMap.set(row.old_id, Number(row.wage) || 0);
    });
    return wageMap;
  },

  // 2. ดึงข้อมูล Transaction ไม้เปียก จาก MySQL เก่า
  getOldWetWoodTransactions: async (mysqlPool, startDate, endDate) => {
    const mysqlQuery = `
      SELECT 
        wsa.id AS wood_size_amount_map_id,
        bc.barcode_id,
        DATE(bc.date_create) AS produce_date,
        ws.id AS wood_size_id,
        mwd.wet_wood_type_id,
        wsa.amount,
        em.id AS sorter_id,
        mwd.truck_company_id AS ws_customer_id,
        round(((MID(ws.wood_code,6,1)+MID(ws.wood_code,7,1)/8)*(IF(MID(ws.wood_code,8,1)="A",10,IF(MID(ws.wood_code,8,1)="B",11,IF(MID(ws.wood_code,8,1)="C",12,IF(MID(ws.wood_code,8,1)="D",13,IF(MID(ws.wood_code,8,1)="E",14,IF(MID(ws.wood_code,8,1)="F",15,IF(MID(ws.wood_code,8,1)="G",16,IF(MID(ws.wood_code,8,1)="H",17,IF(MID(ws.wood_code,8,1)="I",18,IF(MID(ws.wood_code,8,1)="J",19,IF(MID(ws.wood_code,8,1)="K",20,MID(ws.wood_code,8,1))))))))))))+MID(ws.wood_code,9,1)/8)*(RIGHT(ws.wood_code,3)/100)*0.0228 * wsa.amount),5) as volumn
      FROM mobile_wet_wood_data mwd
      LEFT JOIN mobile_wet_wood_data_sorter_info mwds ON mwds.mobile_wet_wood_data_sorter_info_list_id = mwd.id
      LEFT JOIN sorter_info si ON si.id = mwds.sorter_info_id
      LEFT JOIN sorter_info_wood_size_amount_map swsa ON swsa.sorter_info_amount_map_id = si.id
      LEFT JOIN wood_size_amount_map wsa ON wsa.id = swsa.wood_size_amount_map_id 
      LEFT JOIN wood_size ws ON ws.id = wsa.wood_size_id
      LEFT JOIN barcode bc ON bc.id = mwd.barcode_id
      LEFT JOIN user us ON us.id = si.sorter_id
      LEFT JOIN employee em ON em.code = us.username
      WHERE 1=1
        AND mwd.time_created >= ? AND mwd.time_created <= ?
        AND wsa.id IS NOT null
      GROUP BY wsa.id
    `;
    
    // แปลงวันที่ให้รวมเวลา เพื่อดึงจาก time_created ได้แม่นยำ
    const startDateTime = `${startDate} 00:00:00`;
    const endDateTime = `${endDate} 23:59:59`;
    
    const [oldData] = await mysqlPool.query(mysqlQuery, [startDateTime, endDateTime]);
    return oldData;
  },

  // 3. อัปเดตข้อมูลแบบ Bulk ลง PostgreSQL
  upsertWetWoodTransactions: async (insertValues) => {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      
      const chunkSize = 3000;
      let totalSynced = 0;

      for (let i = 0; i < insertValues.length; i += chunkSize) {
        const chunk = insertValues.slice(i, i + chunkSize);
        
        const upsertQuery = format(`
          INSERT INTO transaction_wet_woods (
            wood_size_amount_map_id, branch_id, barcode_id, produce_date, 
            wood_size_id, wet_wood_type_id, sorter_id, ws_customer_id, 
            amount, volumn, unit_wage
          ) 
          VALUES %L 
          ON CONFLICT (branch_id, wood_size_amount_map_id) 
          DO UPDATE SET 
            barcode_id = EXCLUDED.barcode_id,
            produce_date = EXCLUDED.produce_date,
            wood_size_id = EXCLUDED.wood_size_id,
            wet_wood_type_id = EXCLUDED.wet_wood_type_id,
            sorter_id = EXCLUDED.sorter_id,
            ws_customer_id = EXCLUDED.ws_customer_id,
            amount = EXCLUDED.amount,
            volumn = EXCLUDED.volumn,
            unit_wage = EXCLUDED.unit_wage
        `, chunk);

        await client.query(upsertQuery);
        totalSynced += chunk.length;
      }

      await client.query('COMMIT');
      return totalSynced;
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  },

  // 4. ลบข้อมูลไม้เปียกที่ถูกเคลียร์ในระบบเก่า (เพื่อให้ข้อมูลตรงกันทั้งสองฝั่ง)
  cleanupDeletedWetWoodTransactions: async (branchId, startDate, endDate, activeIds) => {
    let query;
    let params;

    if (activeIds && activeIds.length > 0) {
      query = `
        DELETE FROM transaction_wet_woods
        WHERE branch_id = $1
          AND produce_date BETWEEN $2 AND $3
          AND wood_size_amount_map_id != ALL($4::bigint[])
      `;
      params = [branchId, startDate, endDate, activeIds];
    } else {
      query = `
        DELETE FROM transaction_wet_woods
        WHERE branch_id = $1
          AND produce_date BETWEEN $2 AND $3
      `;
      params = [branchId, startDate, endDate];
    }

    await pool.query(query, params);
  },

  // ==========================================
  // ─── ส่วนที่เพิ่มใหม่สำหรับ นำเข้าข้อมูลไม้แห้ง ───
  // ==========================================

  // 1. ดึงเรทค่าแรงทั้ง 2 แบบ จาก PostgreSQL (เผื่อต้องอัปเดตเรทใหม่ในอนาคต)
  getDryWagesByBranch: async (branchId) => {
    const query = `
      SELECT old_id, wage, wage_sorting_cut_wood 
      FROM master_wood_sizes 
      WHERE branch_id = $1
    `;
    const { rows } = await pool.query(query, [branchId]);
    
    const wageMap = new Map();
    rows.forEach(row => {
      wageMap.set(row.old_id, {
        wage: Number(row.wage) || 0,
        wage_cut: Number(row.wage_sorting_cut_wood) || 0
      });
    });
    return wageMap;
  },

  // 2. ดึงข้อมูล Transaction ไม้แห้ง จาก MySQL เก่า
  getOldDryWoodTransactions: async (mysqlPool, startDate, endDate) => {
    const mysqlQuery = `
      SELECT 
        wsa.id AS wood_size_amount_map_id,
        bc.barcode_id,
        DATE(bc.date_create) AS produce_date,
        ws.id AS wood_size_id,
        mdd.wood_store_id,
        wsa.amount,
        em.id AS sorter_id,
        st.code AS store_code, -- ดึง code มาเพื่อเช็คเงื่อนไขค่าแรงใน Node.js
        round(((MID(ws.wood_code,6,1)+MID(ws.wood_code,7,1)/8)*(IF(MID(ws.wood_code,8,1)="A",10,IF(MID(ws.wood_code,8,1)="B",11,IF(MID(ws.wood_code,8,1)="C",12,IF(MID(ws.wood_code,8,1)="D",13,IF(MID(ws.wood_code,8,1)="E",14,IF(MID(ws.wood_code,8,1)="F",15,IF(MID(ws.wood_code,8,1)="G",16,IF(MID(ws.wood_code,8,1)="H",17,IF(MID(ws.wood_code,8,1)="I",18,IF(MID(ws.wood_code,8,1)="J",19,IF(MID(ws.wood_code,8,1)="K",20,MID(ws.wood_code,8,1))))))))))))+MID(ws.wood_code,9,1)/8)*(RIGHT(ws.wood_code,3)/100)*0.0228 * wsa.amount),5) as volumn
      FROM mobile_dry_wood_data mdd
      LEFT JOIN mobile_dry_wood_data_sorter_info mwds ON mwds.mobile_dry_wood_data_sorter_info_list_id = mdd.id
      LEFT JOIN sorter_info si ON si.id = mwds.sorter_info_id
      LEFT JOIN sorter_info_wood_size_amount_map swsa ON swsa.sorter_info_amount_map_id = si.id
      LEFT JOIN wood_size_amount_map wsa ON wsa.id = swsa.wood_size_amount_map_id 
      LEFT JOIN wood_size ws ON ws.id = wsa.wood_size_id
      LEFT JOIN barcode bc ON bc.id = mdd.barcode_id
      LEFT JOIN wood_zone_location wzl ON wzl.barcode_id = bc.id
      LEFT JOIN user us ON us.id = si.sorter_id
      LEFT JOIN employee em ON em.code = us.username
      LEFT JOIN wood_store st ON st.id = mdd.wood_store_id
      WHERE 1=1
        AND wzl.date_created >= ? AND mdd.time_created <= ?
        AND wsa.id IS NOT null
      GROUP BY wsa.id
    `;
    
    const startDateTime = `${startDate} 00:00:00`;
    const endDateTime = `${endDate} 23:59:59`;
    
    const [oldData] = await mysqlPool.query(mysqlQuery, [startDateTime, endDateTime]);
    return oldData;
  },

  // 3. อัปเดตข้อมูลแบบ Bulk ลง PostgreSQL
  upsertDryWoodTransactions: async (insertValues) => {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const chunkSize = 3000;
      let totalSynced = 0;

      for (let i = 0; i < insertValues.length; i += chunkSize) {
        const chunk = insertValues.slice(i, i + chunkSize);
        const upsertQuery = format(`
          INSERT INTO transaction_dry_woods (
            wood_size_amount_map_id, branch_id, barcode_id, produce_date, 
            wood_size_id, wood_store_id, sorter_id, 
            amount, volumn, unit_wage
          ) 
          VALUES %L 
          ON CONFLICT (branch_id, wood_size_amount_map_id) 
          DO UPDATE SET 
            barcode_id = EXCLUDED.barcode_id,
            produce_date = EXCLUDED.produce_date,
            wood_size_id = EXCLUDED.wood_size_id,
            wood_store_id = EXCLUDED.wood_store_id,
            sorter_id = EXCLUDED.sorter_id,
            amount = EXCLUDED.amount,
            volumn = EXCLUDED.volumn,
            unit_wage = EXCLUDED.unit_wage
        `, chunk);

        await client.query(upsertQuery);
        totalSynced += chunk.length;
      }
      await client.query('COMMIT');
      return totalSynced;
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  },

  // 4. ลบข้อมูลไม้แห้งที่หายไป
  cleanupDeletedDryWoodTransactions: async (branchId, startDate, endDate, activeIds) => {
    let query; let params;
    if (activeIds && activeIds.length > 0) {
      query = `DELETE FROM transaction_dry_woods WHERE branch_id = $1 AND produce_date BETWEEN $2 AND $3 AND wood_size_amount_map_id != ALL($4::bigint[])`;
      params = [branchId, startDate, endDate, activeIds];
    } else {
      query = `DELETE FROM transaction_dry_woods WHERE branch_id = $1 AND produce_date BETWEEN $2 AND $3`;
      params = [branchId, startDate, endDate];
    }
    await pool.query(query, params);
  },

  // ─── ดึงข้อมูลรายละเอียดไม้เปียก (Transaction - แบ่งหน้า) ───
  getWetWoods: async (filters) => {
    return TransactionModel._getPaginatedStoreWoods({
      filters,
      fromAndJoins: `
        FROM transaction_wet_woods tww
        LEFT JOIN master_wood_sizes ws ON ws.old_id = tww.wood_size_id AND tww.branch_id = ws.branch_id
        LEFT JOIN master_wet_wood_types wt ON wt.old_id = tww.wet_wood_type_id AND tww.branch_id = wt.branch_id
        LEFT JOIN master_truck_companies tc ON tc.old_id = tww.ws_customer_id AND tww.branch_id = tc.branch_id
      `,
      selectColumns: `
        tww.id,
        tww.produce_date,
        tww.barcode_id,
        wt.code as wet_wood_code,
        ws.wood_code,
        tww.amount,
        tww.volumn,
        tc.name as companies_name
      `,
      tableAlias: 'tww',
      storeCol: 'wt.code'
    });
  },

  // ─── ดึงข้อมูลรายละเอียดไม้แห้ง (Transaction - แบ่งหน้า) ───
  getDryWoods: async (filters) => {
    return TransactionModel._getPaginatedStoreWoods({
      filters,
      fromAndJoins: `
        FROM transaction_dry_woods tdw
        LEFT JOIN master_wood_sizes ws ON ws.old_id = tdw.wood_size_id AND tdw.branch_id = ws.branch_id
        LEFT JOIN master_wood_stores st ON st.old_id = tdw.wood_store_id AND tdw.branch_id = st.branch_id
      `,
      selectColumns: `
        tdw.id,
        tdw.produce_date,
        tdw.barcode_id,
        st.code as wood_store_code,
        ws.wood_code,
        tdw.amount,
        tdw.volumn
      `,
      tableAlias: 'tdw',
      storeCol: 'st.code'
    });
  },

  _getPaginatedStoreWoods: async ({ filters, fromAndJoins, selectColumns, tableAlias, storeCol }) => {
    const { branch_id, start_date, end_date, store_code_start, store_code_end, page, limit } = filters;

    let where = `WHERE ${tableAlias}.branch_id = $1 AND DATE(${tableAlias}.produce_date) BETWEEN $2::date AND $3::date`;
    const params = [branch_id, start_date, end_date];
    let paramIndex = 4;

    if (store_code_start && store_code_end) {
      where += ` AND ${storeCol} BETWEEN $${paramIndex++} AND $${paramIndex++}`;
      params.push(store_code_start, store_code_end);
    } else if (store_code_start) {
      where += ` AND ${storeCol} >= $${paramIndex++}`;
      params.push(store_code_start);
    } else if (store_code_end) {
      where += ` AND ${storeCol} <= $${paramIndex++}`;
      params.push(store_code_end);
    }

    const safePage = Math.max(1, parseInt(page, 10) || 1);
    const safeLimit = Math.min(100, Math.max(1, parseInt(limit, 10) || 20));
    const offset = (safePage - 1) * safeLimit;

    const summaryQuery = `
      SELECT
        COUNT(*)::int AS total,
        COALESCE(SUM(${tableAlias}.amount), 0) AS total_amount,
        COALESCE(SUM(${tableAlias}.volumn), 0) AS total_volumn
      ${fromAndJoins}
      ${where}
    `;

    const dataQuery = `
      SELECT ${selectColumns}
      ${fromAndJoins}
      ${where}
      ORDER BY ${tableAlias}.produce_date DESC, ${tableAlias}.barcode_id ASC, ${tableAlias}.id DESC
      LIMIT $${paramIndex} OFFSET $${paramIndex + 1}
    `;

    const [summaryRes, dataRes] = await Promise.all([
      pool.query(summaryQuery, params),
      pool.query(dataQuery, [...params, safeLimit, offset])
    ]);

    const summary = summaryRes.rows[0] || {};
    const total = summary.total || 0;

    return {
      rows: dataRes.rows,
      total,
      page: safePage,
      limit: safeLimit,
      totalPages: Math.max(1, Math.ceil(total / safeLimit)),
      grandTotal: {
        total_amount: Number(summary.total_amount) || 0,
        total_volumn: Number(summary.total_volumn) || 0
      }
    };
  },
};

module.exports = TransactionModel;