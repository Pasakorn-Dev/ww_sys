const pool = require('../config/db');

const buildStoreCodeFilter = ({ store_code_start, store_code_end, store_code }, params) => {
  if (store_code_start && store_code_end) {
    params.push(store_code_start, store_code_end);
    return `AND swt.code BETWEEN $${params.length - 1} AND $${params.length}`;
  }
  if (store_code_start) {
    params.push(store_code_start);
    return `AND swt.code >= $${params.length}`;
  }
  if (store_code_end) {
    params.push(store_code_end);
    return `AND swt.code <= $${params.length}`;
  }
  if (store_code) {
    params.push(store_code);
    return `AND swt.code = $${params.length}`;
  }
  return '';
};

const buildProductionCoverExtraFilters = (filters, params) => {
  const filterColumns = [
    'transaction_type_id',
    'log_wood_type_id',
    'log_wood_eval_size_id',
    'ws_customer_id',
    'saw_time_id'
  ];
  return filterColumns.reduce((sql, col) => {
    if (filters[col]) {
      params.push(filters[col]);
      return `${sql}\n        AND t.${col} = $${params.length}`;
    }
    return sql;
  }, '');
};

const ReportModel = {
  getProductionCoverReport: async (filters) => {
    const { branch_id, start_date, end_date } = filters;
    const params = [branch_id, start_date, end_date];
    const storeCodeCondition = buildStoreCodeFilter(filters, params);
    const extraFilterCondition = buildProductionCoverExtraFilters(filters, params);

    // Query จัดกลุ่มและรวมผลยอด amount และ volumn
    const query = `
      SELECT 
        b.branch_name,
        -- swt.code AS store_code,
        ws.is_special,
        ws.grade,
        ws.wood_code,
        SUM(t.amount) AS total_amount,
        SUM(t.volumn) AS total_volumn
      FROM transaction_saw_woods t
      INNER JOIN branches b ON t.branch_id = b.id
      INNER JOIN master_wood_sizes ws ON t.wood_size_id = ws.old_id AND t.branch_id = ws.branch_id
      LEFT JOIN master_saw_wood_types swt ON t.saw_wood_type_id = swt.old_id AND t.branch_id = swt.branch_id
      WHERE t.branch_id = $1
        AND t.produce_date BETWEEN $2 AND $3
        ${storeCodeCondition}
        ${extraFilterCondition}
      GROUP BY 
        b.branch_name, 
        -- swt.code, 
        ws.is_special, 
        ws.grade, 
        ws.wood_code
      ORDER BY 
        ws.is_special ASC, 
        ws.grade ASC, 
        ws.wood_code ASC
    `;

    const { rows } = await pool.query(query, params);
    return rows;
  },

  // 💡 เพิ่มฟังก์ชันรูปแบบที่ 2 (จัดกลุ่มตามชุดเลื่อย)
  getProductionCoverReportFormat2: async (filters) => {
    const { branch_id, start_date, end_date } = filters;
    const params = [branch_id, start_date, end_date];
    const storeCodeCondition = buildStoreCodeFilter(filters, params);
    const extraFilterCondition = buildProductionCoverExtraFilters(filters, params);

    const query = `
      SELECT 
        b.branch_name,
        ws.is_special,
        ws.grade,
        t.saw_name,
        emp.name as sawer_name,
        ws.wood_code,
        SUM(t.amount) AS total_amount,
        SUM(t.volumn) AS total_volumn
      FROM transaction_saw_woods t
      INNER JOIN branches b ON t.branch_id = b.id
      INNER JOIN master_wood_sizes ws ON t.wood_size_id = ws.old_id AND t.branch_id = ws.branch_id
      LEFT JOIN master_saw_wood_types swt ON t.saw_wood_type_id = swt.old_id AND t.branch_id = swt.branch_id
      LEFT JOIN master_employees emp on t.sawer_id = emp.old_id and t.branch_id = emp.branch_id
      WHERE t.branch_id = $1
        AND t.produce_date BETWEEN $2 AND $3
        ${storeCodeCondition}
        ${extraFilterCondition}
      GROUP BY 
        b.branch_name, 
        ws.is_special, 
        ws.grade, 
        t.saw_name,
        emp.name,
        ws.wood_code
      ORDER BY 
        t.saw_name ASC,
        ws.is_special ASC, 
        ws.grade ASC, 
        ws.wood_code ASC
    `;

    const { rows } = await pool.query(query, params);
    return rows;
  },

  // เพิ่มต่อท้ายฟังก์ชันใน ReportModel
  getAveragePriceReport: async (filters) => {
    const { branch_id, start_date, end_date, store_code } = filters;

    // แก้ไข is_special: false = ปกติ, true = พิเศษ ให้ถูกต้องตามโครงสร้างระบบ
    const query = `
      WITH BaseData AS (
        SELECT 
          t.saw_name
          ,SUM(CASE WHEN ws.is_special = false AND ws.grade = 'AB' THEN t.volumn ELSE 0 END) AS vol_normal_ab
          ,SUM(CASE WHEN ws.is_special = true AND ws.grade = 'AB' THEN t.volumn ELSE 0 END) AS vol_special_ab
          ,SUM(CASE WHEN ws.grade = 'AB' THEN t.volumn ELSE 0 END) AS vol_ab
          
          ,SUM(CASE WHEN ws.is_special = false AND ws.grade = 'C' THEN t.volumn ELSE 0 END) AS vol_normal_c
          ,SUM(CASE WHEN ws.is_special = true AND ws.grade = 'C' THEN t.volumn ELSE 0 END) AS vol_special_c
          ,SUM(CASE WHEN ws.grade = 'C' THEN t.volumn ELSE 0 END) AS vol_c
        
          ,SUM(CASE WHEN ws.is_special = false AND ws.grade = 'P' THEN t.volumn ELSE 0 END) AS vol_normal_p
          ,SUM(CASE WHEN ws.is_special = true AND ws.grade = 'P' THEN t.volumn ELSE 0 END) AS vol_special_p
          ,SUM(CASE WHEN ws.grade = 'P' THEN t.volumn ELSE 0 END) AS vol_p
        
          ,SUM(CASE WHEN ws.is_special = false AND ws.grade = 'PP' THEN t.volumn ELSE 0 END) AS vol_normal_pp
          ,SUM(CASE WHEN ws.is_special = true AND ws.grade = 'PP' THEN t.volumn ELSE 0 END) AS vol_special_pp
          ,SUM(CASE WHEN ws.grade = 'PP' THEN t.volumn ELSE 0 END) AS vol_pp
        
          ,SUM(CASE WHEN ws.is_special = false AND ws.grade = 'AB' THEN t.net_price ELSE 0 END) AS price_normal_ab
          ,SUM(CASE WHEN ws.is_special = true AND ws.grade = 'AB' THEN t.net_price ELSE 0 END) AS price_special_ab
          ,SUM(CASE WHEN ws.grade = 'AB' THEN t.net_price ELSE 0 END) AS price_ab
          
          ,SUM(CASE WHEN ws.is_special = false AND ws.grade = 'C' THEN t.net_price ELSE 0 END) AS price_normal_c
          ,SUM(CASE WHEN ws.is_special = true AND ws.grade = 'C' THEN t.net_price ELSE 0 END) AS price_special_c
          ,SUM(CASE WHEN ws.grade = 'C' THEN t.net_price ELSE 0 END) AS price_c
        
          ,SUM(CASE WHEN ws.is_special = false AND ws.grade = 'P' THEN t.net_price ELSE 0 END) AS price_normal_p
          ,SUM(CASE WHEN ws.is_special = true AND ws.grade = 'P' THEN t.net_price ELSE 0 END) AS price_special_p
          ,SUM(CASE WHEN ws.grade = 'P' THEN t.net_price ELSE 0 END) AS price_p
        
          ,SUM(CASE WHEN ws.is_special = false AND ws.grade = 'PP' THEN t.net_price ELSE 0 END) AS price_normal_pp
          ,SUM(CASE WHEN ws.is_special = true AND ws.grade = 'PP' THEN t.net_price ELSE 0 END) AS price_special_pp
          ,SUM(CASE WHEN ws.grade = 'PP' THEN t.net_price ELSE 0 END) AS price_pp

          ,SUM(t.volumn) AS total_volumn
          ,SUM(t.net_price) AS total_price
        FROM transaction_saw_woods t
        INNER JOIN master_wood_sizes ws ON t.wood_size_id = ws.old_id AND t.branch_id = ws.branch_id
        LEFT JOIN master_saw_wood_types swt ON t.saw_wood_type_id = swt.old_id AND t.branch_id = swt.branch_id
        WHERE t.net_price <> 0
          and t.branch_id = $1
          AND t.produce_date BETWEEN $2 AND $3
          ${store_code ? `AND swt.code = $4` : ``}
        GROUP BY t.saw_name
      )
      SELECT 
        saw_name
        ,price_normal_ab, vol_normal_ab
        ,price_special_ab, vol_special_ab
        ,price_ab, vol_ab

        ,price_normal_c, vol_normal_c
        ,price_special_c, vol_special_c
        ,price_c, vol_c

        ,price_normal_p, vol_normal_p
        ,price_special_p, vol_special_p
        ,price_p, vol_p

        ,price_normal_pp, vol_normal_pp
        ,price_special_pp, vol_special_pp
        ,price_pp, vol_pp

        ,total_price, total_volumn

        ,(price_normal_ab / NULLIF(vol_normal_ab, 0)) AS normal_ab
        ,(price_special_ab / NULLIF(vol_special_ab, 0)) AS special_ab
        ,(price_ab / NULLIF(vol_ab, 0)) AS avg_ab

        ,(price_normal_c / NULLIF(vol_normal_c, 0)) AS normal_c
        ,(price_special_c / NULLIF(vol_special_c, 0)) AS special_c
        ,(price_c / NULLIF(vol_c, 0)) AS avg_c

        ,(price_normal_p / NULLIF(vol_normal_p, 0)) AS normal_p
        ,(price_special_p / NULLIF(vol_special_p, 0)) AS special_p
        ,(price_p / NULLIF(vol_p, 0)) AS avg_p

        ,(price_normal_pp / NULLIF(vol_normal_pp, 0)) AS normal_pp
        ,(price_special_pp / NULLIF(vol_special_pp, 0)) AS special_pp
        ,(price_pp / NULLIF(vol_pp, 0)) AS avg_pp

        ,(total_price / NULLIF(total_volumn, 0)) AS avg_total
      FROM BaseData 
      ORDER BY saw_name;
    `;

    const params = [branch_id, start_date, end_date];
    if (store_code) params.push(store_code);

    const { rows } = await pool.query(query, params);
    return rows;
  },

  // เพิ่มต่อท้ายฟังก์ชันเดิมใน ReportModel
  getProductionThickMilReport: async (filters) => {

    const { branch_id, start_date, end_date, grade, store_code } = filters;
    
    let query = `
      SELECT 
          concat(SUBSTRING(mws.wood_code FROM 6 FOR 2),'-',SUBSTRING(mws.wood_code FROM 3 FOR 3)) as thick_mil
          ,max(mws.thick) as thick
	        ,max(mws.length) as length
          ,RIGHT(mws.wood_code, 7) AS wood_code
          ,SUM(tsw.volumn) AS ab_volumn
          ,SUM(tsw.net_price) AS ab_amount
      FROM transaction_saw_woods tsw
      JOIN master_wood_sizes mws 
        ON mws.old_id = tsw.wood_size_id 
        AND tsw.branch_id = mws.branch_id
      LEFT JOIN master_saw_wood_types swt 
        ON tsw.saw_wood_type_id = swt.old_id 
        AND tsw.branch_id = swt.branch_id
      WHERE 1=1 
        AND tsw.branch_id = $1
        AND DATE(tsw.produce_date) BETWEEN $2 AND $3
    `;

    const params = [branch_id, start_date, end_date];

    // ตรวจสอบเงื่อนไขเกรด
    if (grade && grade !== 'ALL') {
      query += ` and mws.grade = $4`;
      params.push(grade);
    } else if (grade === 'ALL') {
      query += ` and mws.grade IN ('AB', 'C', 'P', 'PP')`;
    }

    // เพิ่มเงื่อนไขค้นหาสโตร์ ถ้ามีการส่งมา
    if (store_code) {
      query += ` AND swt.code = $5`;
      params.push(store_code);
    }
    
    query += `
      GROUP BY 
        thick_mil, 
	      wood_code,
        mws.length
      ORDER BY 
        thick_mil ASC, 
        mws.length ASC,
        wood_code ASC
    `;

    const { rows } = await pool.query(query, params);
    return rows;
  },

  // เพิ่มต่อท้ายฟังก์ชันใน ReportModel
  getSawerPerformanceReport: async (filters) => {
    const { branch_id, start_date, end_date } = filters;

    const query = `
      SELECT 
        t.saw_name AS department,
        em.name AS sawer,
        cp.name AS source,
        SUM(CASE WHEN ws.is_special = false AND ws.grade = 'AB' THEN t.volumn ELSE 0 END) AS vol_normal_ab,
        SUM(CASE WHEN ws.is_special = true AND ws.grade = 'AB' THEN t.volumn ELSE 0 END) AS vol_special_ab,
        SUM(CASE WHEN ws.grade = 'AB' THEN t.volumn ELSE 0 END) AS vol_ab,
        
        SUM(CASE WHEN ws.is_special = false AND ws.grade = 'C' THEN t.volumn ELSE 0 END) AS vol_normal_c,
        SUM(CASE WHEN ws.is_special = true AND ws.grade = 'C' THEN t.volumn ELSE 0 END) AS vol_special_c,
        SUM(CASE WHEN ws.grade = 'C' THEN t.volumn ELSE 0 END) AS vol_c,

        SUM(CASE WHEN ws.is_special = false AND ws.grade = 'P' THEN t.volumn ELSE 0 END) AS vol_normal_p,
        SUM(CASE WHEN ws.is_special = true AND ws.grade = 'P' THEN t.volumn ELSE 0 END) AS vol_special_p,
        SUM(CASE WHEN ws.grade = 'P' THEN t.volumn ELSE 0 END) AS vol_p,

        SUM(CASE WHEN ws.is_special = false AND ws.grade = 'PP' THEN t.volumn ELSE 0 END) AS vol_normal_pp,
        SUM(CASE WHEN ws.is_special = true AND ws.grade = 'PP' THEN t.volumn ELSE 0 END) AS vol_special_pp,
        SUM(CASE WHEN ws.grade = 'PP' THEN t.volumn ELSE 0 END) AS vol_pp,

        SUM(t.volumn) AS total_volumn
      FROM transaction_saw_woods t
      INNER JOIN master_wood_sizes ws ON t.wood_size_id = ws.old_id AND t.branch_id = ws.branch_id
      LEFT JOIN master_saw_wood_types swt ON t.saw_wood_type_id = swt.old_id AND t.branch_id = swt.branch_id
      LEFT JOIN master_employees em ON t.sawer_id = em.old_id AND t.branch_id = em.branch_id
      LEFT JOIN master_truck_companies cp ON t.ws_customer_id = cp.old_id AND t.branch_id = cp.branch_id
      WHERE t.branch_id = $1
        AND DATE(t.produce_date) BETWEEN $2 AND $3
      GROUP BY t.saw_name, em.name, cp.name
      ORDER BY t.saw_name ASC, em.name ASC
    `;

    const params = [branch_id, start_date, end_date];
    const { rows } = await pool.query(query, params);
    return rows;
  },

  // 💡 เพิ่มฟังก์ชันนี้ต่อท้ายฟังก์ชันเดิม (รูปแบบที่ 2: สรุปเฉพาะแผนก)
  getSawerPerformanceReportFormat2: async (filters) => {
    const { branch_id, start_date, end_date } = filters;

    const query = `
      SELECT 
        t.saw_name AS department,
        'รวมทุกนายม้า' AS sawer,
        'รวมทุกแหล่งที่มา' AS source,
        SUM(CASE WHEN ws.is_special = false AND ws.grade = 'AB' THEN t.volumn ELSE 0 END) AS vol_normal_ab,
        SUM(CASE WHEN ws.is_special = true AND ws.grade = 'AB' THEN t.volumn ELSE 0 END) AS vol_special_ab,
        SUM(CASE WHEN ws.grade = 'AB' THEN t.volumn ELSE 0 END) AS vol_ab,
        
        SUM(CASE WHEN ws.is_special = false AND ws.grade = 'C' THEN t.volumn ELSE 0 END) AS vol_normal_c,
        SUM(CASE WHEN ws.is_special = true AND ws.grade = 'C' THEN t.volumn ELSE 0 END) AS vol_special_c,
        SUM(CASE WHEN ws.grade = 'C' THEN t.volumn ELSE 0 END) AS vol_c,

        SUM(CASE WHEN ws.is_special = false AND ws.grade = 'P' THEN t.volumn ELSE 0 END) AS vol_normal_p,
        SUM(CASE WHEN ws.is_special = true AND ws.grade = 'P' THEN t.volumn ELSE 0 END) AS vol_special_p,
        SUM(CASE WHEN ws.grade = 'P' THEN t.volumn ELSE 0 END) AS vol_p,

        SUM(CASE WHEN ws.is_special = false AND ws.grade = 'PP' THEN t.volumn ELSE 0 END) AS vol_normal_pp,
        SUM(CASE WHEN ws.is_special = true AND ws.grade = 'PP' THEN t.volumn ELSE 0 END) AS vol_special_pp,
        SUM(CASE WHEN ws.grade = 'PP' THEN t.volumn ELSE 0 END) AS vol_pp,

        SUM(t.volumn) AS total_volumn
      FROM transaction_saw_woods t
      INNER JOIN master_wood_sizes ws ON t.wood_size_id = ws.old_id AND t.branch_id = ws.branch_id
      -- 💡 สังเกตว่าไม่ต้อง LEFT JOIN พนักงาน หรือ แหล่งที่มา เพื่อให้ฐานข้อมูลประมวลผลเร็วขึ้น
      WHERE t.branch_id = $1
        AND DATE(t.produce_date) BETWEEN $2 AND $3
      GROUP BY t.saw_name
      ORDER BY t.saw_name ASC
    `;

    const params = [branch_id, start_date, end_date];
    const { rows } = await pool.query(query, params);
    return rows;
  },

  // เพิ่มต่อท้ายฟังก์ชันใน ReportModel
  getDailyProductionReport: async (filters) => {
    const { branch_id, start_date, end_date } = filters;

    // ใช้ DATE() เพื่อให้ชัวร์ว่า Group By ตามวันได้อย่างถูกต้อง
    const query = `
      SELECT 
        DATE(t.produce_date) AS produce_date,
        SUM(CASE WHEN ws.is_special = false AND ws.grade = 'AB' THEN t.volumn ELSE 0 END) AS vol_normal_ab,
        SUM(CASE WHEN ws.is_special = true AND ws.grade = 'AB' THEN t.volumn ELSE 0 END) AS vol_special_ab,
        
        SUM(CASE WHEN ws.is_special = false AND ws.grade = 'C' THEN t.volumn ELSE 0 END) AS vol_normal_c,
        SUM(CASE WHEN ws.is_special = true AND ws.grade = 'C' THEN t.volumn ELSE 0 END) AS vol_special_c,
        
        SUM(CASE WHEN ws.is_special = false AND ws.grade = 'P' THEN t.volumn ELSE 0 END) AS vol_normal_p,
        SUM(CASE WHEN ws.is_special = true AND ws.grade = 'P' THEN t.volumn ELSE 0 END) AS vol_special_p,
        
        SUM(CASE WHEN ws.is_special = false AND ws.grade = 'PP' THEN t.volumn ELSE 0 END) AS vol_normal_pp,
        SUM(CASE WHEN ws.is_special = true AND ws.grade = 'PP' THEN t.volumn ELSE 0 END) AS vol_special_pp,
        
        SUM(t.volumn) AS total_volumn
      FROM transaction_saw_woods t
      INNER JOIN master_wood_sizes ws ON t.wood_size_id = ws.old_id AND t.branch_id = ws.branch_id
      WHERE t.branch_id = $1
        AND DATE(t.produce_date) BETWEEN $2 AND $3
      GROUP BY DATE(t.produce_date)
      ORDER BY DATE(t.produce_date) ASC
    `;

    const params = [branch_id, start_date, end_date];
    const { rows } = await pool.query(query, params);
    return rows;
  },

  // เพิ่มต่อท้ายฟังก์ชันใน ReportModel
  getSawerPerformanceByLengthReport: async (filters) => {
    const { branch_id, start_date, end_date, grade_group } = filters;

    // กำหนดเงื่อนไขเกรดไม้ตามที่ User เลือก (AB_C หรือ P_PP)
    let gradeCondition = `IN ('AB', 'C')`; 
    if (grade_group === 'P_PP') {
      gradeCondition = `IN ('P', 'PP')`;
    }

    const query = `
      WITH BaseData AS (
          SELECT
              em.code AS employee_code,
              em.name AS employee_name,
              -- 💡 เช็คเงื่อนไข C สด (C_F)
              CASE
                  WHEN ws.grade = 'C' AND SUBSTRING(ws.wood_code FROM 6 FOR 4) IN ('0404', '0505')
                  THEN 'C_F'
                  ELSE ws.grade
              END AS grade,
              ws.length,
              tsw.volumn
          FROM transaction_saw_woods tsw
          LEFT JOIN master_wood_sizes ws ON ws.old_id = tsw.wood_size_id AND ws.branch_id = tsw.branch_id
          LEFT JOIN master_employees em ON em.old_id = tsw.sawer_id AND em.branch_id = tsw.branch_id
          WHERE tsw.branch_id = $1
            AND DATE(tsw.produce_date) BETWEEN $2 AND $3
            AND ws.grade ${gradeCondition}
      )
      SELECT
          employee_code,
          employee_name,
          grade,
          length,
          SUM(volumn) AS total_volumn
      FROM BaseData
      GROUP BY employee_code, employee_name, grade, length
      ORDER BY employee_code ASC, grade ASC, length ASC;
    `;

    const params = [branch_id, start_date, end_date];
    const { rows } = await pool.query(query, params);
    return rows;
  },

  // 💡 สร้างฟังก์ชันรับค่าตัวกรอง (filters) ที่ผู้ใช้เลือกจากหน้าเว็บ
  getSawerPerformanceByLengthReportFormat2: async (filters) => {
    // 💡 แกะกล่อง filters ดึงตัวแปร สาขา, วันเริ่มต้น, วันสิ้นสุด, และกลุ่มเกรด ออกมาใช้งาน
    const { branch_id, start_date, end_date, grade_group } = filters;

    // 💡 ตั้งค่าเริ่มต้นให้ดึงเฉพาะเกรด AB และ C
    let gradeCondition = `IN ('AB', 'C')`; 
    // 💡 แต่ถ้าผู้ใช้เลือกดูเกรด P และ PP ก็ให้เปลี่ยนเงื่อนไข
    if (grade_group === 'P_PP') {
      gradeCondition = `IN ('P', 'PP')`;
    }

    // 💡 เขียนคำสั่ง SQL 
    const query = `
      -- 💡 WITH BaseData คือการสร้างตารางจำลองชั่วคราว (CTE) เพื่อดึงข้อมูลมารวมกันก่อน
      WITH BaseData AS (
          SELECT
              em.code AS employee_code, -- รหัสพนักงาน
              em.name AS employee_name, -- ชื่อพนักงาน
              tsw.saw_name, -- ชื่อแท่นเลื่อย
              -- 💡 เงื่อนไขพิเศษ: ถ้าเป็นเกรด C และรหัสไม้ตรงกับ 0404 หรือ 0505 ให้เปลี่ยนชื่อเป็น 'C_F' (C สด)
              CASE
                  WHEN ws.grade = 'C' AND SUBSTRING(ws.wood_code FROM 6 FOR 4) IN ('0404', '0505')
                  THEN 'C_F'
                  ELSE ws.grade
              END AS grade,
              ws.length, -- ความยาวไม้
              tsw.volumn -- ปริมาตร
          FROM transaction_saw_woods tsw
          -- 💡 นำตารางขนาดไม้ และ พนักงาน มาเชื่อม (JOIN) เพื่อเอาชื่อและเกรด
          LEFT JOIN master_wood_sizes ws ON ws.old_id = tsw.wood_size_id AND ws.branch_id = tsw.branch_id
          LEFT JOIN master_employees em ON em.old_id = tsw.sawer_id AND em.branch_id = tsw.branch_id
          -- 💡 กรองข้อมูลตาม สาขา, วันที่, และเกรดไม้ ที่ผู้ใช้เลือก
          WHERE tsw.branch_id = $1
            AND DATE(tsw.produce_date) BETWEEN $2 AND $3
            AND ws.grade ${gradeCondition}
      )
      -- 💡 นำตารางจำลองด้านบน มารวมยอดปริมาตร (SUM) 
      SELECT
          employee_code, employee_name, saw_name, grade, length,
          SUM(volumn) AS total_volumn
      FROM BaseData
      -- 💡 จัดกลุ่มข้อมูลที่เหมือนกันเข้าด้วยกัน
      GROUP BY employee_code, employee_name, saw_name, grade, length
      -- 💡 เรียงลำดับข้อมูลก่อนส่งออก
      ORDER BY employee_code ASC, saw_name ASC, grade ASC, length ASC;
    `;

    // 💡 นำตัวแปรมายัดใส่ $1, $2, $3 ใน SQL เพื่อป้องกันการโดนแฮก (SQL Injection)
    const params = [branch_id, start_date, end_date];
    // 💡 ยิงคำสั่งไปที่ฐานข้อมูล รอรับผลลัพธ์กลับมาใส่ตัวแปร rows
    const { rows } = await pool.query(query, params);
    // 💡 ส่งข้อมูลดิบกลับไปให้คนเรียกใช้งาน
    return rows;
  },

  // ==========================================
  // ─── ส่วนที่เพิ่มใหม่: รายงานค่าแรงไม้เปียก (ใบปะหน้า) ───
  // ==========================================
  getWetWoodCoverReport: async (filters) => {
    const { branch_id, start_date, end_date, wet_wood_type } = filters;

    // Query ดึงข้อมูลและรวมผลยอด amount, volumn, net_wage
    let query = `
      SELECT 
        ws.grade
        , ws.is_special
        , ws.wood_code
        , SUM(tww.amount) AS amount
        , SUM(tww.volumn) AS volumn
        , SUM(tww.net_wage) AS net_wage
      FROM transaction_wet_woods tww
      LEFT JOIN master_wet_wood_types wwt ON wwt.old_id = tww.wet_wood_type_id AND wwt.branch_id = tww.branch_id 
      LEFT JOIN master_employees em ON em.old_id = tww.sorter_id AND em.branch_id = tww.branch_id
      LEFT JOIN master_wood_sizes ws ON ws.old_id = tww.wood_size_id AND ws.branch_id = tww.branch_id
      WHERE 1=1 
        AND tww.branch_id = $1
        AND tww.produce_date BETWEEN $2 AND $3
    `;

    const params = [branch_id, start_date, end_date];

    // เพิ่มเงื่อนไขค้นหาประเภทไม้ (ถ้ามีการระบุ)
    if (wet_wood_type) {
        query += ` AND wwt.code = $4`;
        params.push(wet_wood_type);
    }

    query += `
      GROUP BY 
        ws.grade
        , ws.is_special
        , ws.wood_code
      ORDER BY 
        ws.grade ASC, 
        ws.is_special ASC, 
        ws.wood_code ASC
    `;

    const { rows } = await pool.query(query, params);
    return rows;
  },

  // รูปแบบที่ 2: จัดกลุ่มตาม พนักงานจัดเรียง (ไม่แยกรายวัน)
  getWetWoodCoverReportFormat2: async (filters) => {
    const { branch_id, start_date, end_date, wet_wood_type } = filters;

    let query = `
      SELECT 
        em.code AS employee_code
        , em.name AS employee_name
        , ws.grade
        , ws.is_special
        , ws.wood_code
        , SUM(tww.amount) AS amount
        , SUM(tww.volumn) AS volumn
        , SUM(tww.net_wage) AS net_wage
      FROM transaction_wet_woods tww
      LEFT JOIN master_wet_wood_types wwt ON wwt.old_id = tww.wet_wood_type_id AND wwt.branch_id = tww.branch_id 
      LEFT JOIN master_employees em ON em.old_id = tww.sorter_id AND em.branch_id = tww.branch_id
      LEFT JOIN master_wood_sizes ws ON ws.old_id = tww.wood_size_id AND ws.branch_id = tww.branch_id
      WHERE 1=1 
        AND tww.branch_id = $1
        AND tww.produce_date BETWEEN $2 AND $3
    `;

    const params = [branch_id, start_date, end_date];

    if (wet_wood_type) {
        query += ` AND wwt.code = $4`;
        params.push(wet_wood_type);
    }

    query += `
      GROUP BY 
        em.code
        , em.name
        , ws.grade
        , ws.is_special
        , ws.wood_code
      ORDER BY 
        em.code ASC,
        ws.grade ASC, 
        ws.is_special ASC, 
        ws.wood_code ASC
    `;

    const { rows } = await pool.query(query, params);
    return rows;
  },

  // ==========================================
  // ─── ส่วนที่เพิ่มใหม่: รายงานค่าแรงไม้แห้ง (ใบปะหน้า) ───
  // ==========================================

  // รูปแบบที่ 1: แบบปกติ
  getDryWoodCoverReport: async (filters) => {
    const { branch_id, start_date, end_date, store_code } = filters;

    let query = `
      SELECT 
        ws.grade
        , ws.is_special
        , ws.wood_code
        , SUM(tdw.amount) AS amount
        , SUM(tdw.volumn) AS volumn
        , SUM(tdw.net_wage) AS net_wage
      FROM transaction_dry_woods tdw
      LEFT JOIN master_wood_stores wt ON wt.old_id = tdw.wood_store_id AND wt.branch_id = tdw.branch_id 
      LEFT JOIN master_wood_sizes ws ON ws.old_id = tdw.wood_size_id AND ws.branch_id = tdw.branch_id
      WHERE 1=1 
        AND tdw.branch_id = $1
        AND tdw.produce_date BETWEEN $2 AND $3
    `;

    const params = [branch_id, start_date, end_date];

    // 💡 ค้นหารหัสสโตร์: ถ้ามีการส่งค่ามา ให้ค้นหาแบบ LIKE 'ค่าที่ส่งมา%' ถ้าไม่มีให้หาที่ขึ้นต้นด้วย 104
    if (store_code && store_code.trim() !== '') {
        query += ` AND wt.code LIKE $4`;
        params.push(`${store_code}%`);
    } else {
        query += ` AND wt.code LIKE '104%'`;
    }

    query += `
      GROUP BY 
        ws.grade
        , ws.is_special
        , ws.wood_code
      ORDER BY 
        ws.is_special ASC, 
        ws.grade ASC, 
        ws.wood_code ASC
    `;

    const { rows } = await pool.query(query, params);
    return rows;
  },

  // รูปแบบที่ 2: แยกตามพนักงาน
  getDryWoodCoverReportFormat2: async (filters) => {
    const { branch_id, start_date, end_date, store_code } = filters;

    let query = `
      SELECT 
        em.code AS employee_code
        , em.name AS employee_name
        , ws.grade
        , ws.is_special
        , ws.wood_code
        , SUM(tdw.amount) AS amount
        , SUM(tdw.volumn) AS volumn
        , SUM(tdw.net_wage) AS net_wage
      FROM transaction_dry_woods tdw
      LEFT JOIN master_wood_stores wt ON wt.old_id = tdw.wood_store_id AND wt.branch_id = tdw.branch_id 
      LEFT JOIN master_employees em ON em.old_id = tdw.sorter_id AND em.branch_id = tdw.branch_id
      LEFT JOIN master_wood_sizes ws ON ws.old_id = tdw.wood_size_id AND ws.branch_id = tdw.branch_id
      WHERE 1=1 
        AND tdw.branch_id = $1
        AND tdw.produce_date BETWEEN $2 AND $3
    `;

    const params = [branch_id, start_date, end_date];

    // 💡 ค้นหารหัสสโตร์
    if (store_code && store_code.trim() !== '') {
        query += ` AND wt.code LIKE $4`;
        params.push(`${store_code}%`);
    } else {
        query += ` AND wt.code LIKE '104%'`;
    }

    query += `
      GROUP BY 
        em.code
        , em.name
        , ws.grade
        , ws.is_special
        , ws.wood_code
      ORDER BY 
        em.code ASC,
        ws.is_special ASC, 
        ws.grade ASC, 
        ws.wood_code ASC
    `;

    const { rows } = await pool.query(query, params);
    return rows;
  },

  // ==========================================
  // ─── รายงานสรุปค่าแรงจัดเรียงไม้เปียก แยกรายคน ───
  // ==========================================
  getWetWoodPerformanceReport: async (filters) => {
    const { branch_id, start_date, end_date, store_code } = filters;

    // ✅ ใช้ parameterized query ทั้งหมด (เดิมต่อ string ตรง ๆ → SQL Injection)
    const params = [branch_id, start_date, end_date];
    let storeCondition = "";
    if (store_code) {
        const sc = String(store_code);
        if (sc.includes('-')) {
            const [start, end] = sc.split('-');
            params.push(start.trim(), end.trim());
            storeCondition = `AND wwt.code BETWEEN $4 AND $5`;
        } else {
            params.push(sc.trim());
            storeCondition = `AND wwt.code = $4`;
        }
    } else {
        // ค่า Default ถ้าไม่ระบุ (ค่าคงที่ ไม่ได้มาจากผู้ใช้)
        storeCondition = `AND wwt.code BETWEEN '21/00' AND '21/99'`;
    }

    const query = `
      SELECT 
        em.code AS employee_code
        , em.name AS employee_name
        , ws.grade
        , ws.is_special
        , SUM(tww.volumn) AS volumn
        , SUM(tww.net_wage) AS net_wage
      FROM transaction_wet_woods tww
      LEFT JOIN master_wet_wood_types wwt ON wwt.old_id = tww.wet_wood_type_id AND wwt.branch_id = tww.branch_id 
      LEFT JOIN master_employees em ON em.old_id = tww.sorter_id AND em.branch_id = tww.branch_id
      LEFT JOIN master_wood_sizes ws ON ws.old_id = tww.wood_size_id AND ws.branch_id = tww.branch_id
      WHERE 1=1 
        AND tww.branch_id = $1
        AND tww.produce_date BETWEEN $2 AND $3
        ${storeCondition}
      GROUP BY 
        em.code, em.name
        , ws.grade
        , ws.is_special
      ORDER BY 
        em.code ASC,
        ws.grade ASC, 
        ws.is_special ASC
    `;

    const { rows } = await pool.query(query, params);
    return rows;
  },

  // ==========================================
  // ─── รายงานสรุปค่าแรงจัดเรียงไม้แห้ง แยกรายคน ───
  // ==========================================
  getDryWoodPerformanceReport: async (filters) => {
    const { branch_id, start_date, end_date, store_code } = filters;

    // ✅ ใช้ parameterized query ทั้งหมด (เดิมต่อ string ตรง ๆ → SQL Injection)
    const params = [branch_id, start_date, end_date];
    let storeCondition = "";
    if (store_code) {
        const sc = String(store_code);
        if (sc.includes('-')) {
            const [start, end] = sc.split('-');
            params.push(start.trim(), end.trim());
            storeCondition = `AND wst.code BETWEEN $4 AND $5`;
        } else {
            params.push(`${sc.trim().replace(/[\%_]/g, '\$&')}%`); // escape ตัวอักษรพิเศษของ LIKE
            storeCondition = `AND wst.code LIKE $4`;
        }
    } else {
        // ค่า Default สำหรับไม้แห้ง (ค่าคงที่)
        storeCondition = `AND wst.code LIKE '104%'`;
    }

    const query = `
      SELECT 
        em.code AS employee_code
        , em.name AS employee_name
        , ws.grade
        , ws.is_special
        , SUM(tdw.volumn) AS volumn
        , ROUND(SUM(tdw.net_wage)::numeric, 2) AS net_wage
      FROM transaction_dry_woods tdw
      LEFT JOIN master_wood_stores wst ON wst.old_id = tdw.wood_store_id AND wst.branch_id = tdw.branch_id 
      LEFT JOIN master_employees em ON em.old_id = tdw.sorter_id AND em.branch_id = tdw.branch_id
      LEFT JOIN master_wood_sizes ws ON ws.old_id = tdw.wood_size_id AND ws.branch_id = tdw.branch_id
      WHERE 1=1 
        AND tdw.branch_id = $1
        AND tdw.produce_date BETWEEN $2 AND $3
        ${storeCondition}
      GROUP BY 
        em.code, em.name
        , ws.grade
        , ws.is_special
      ORDER BY 
        em.code ASC,
        ws.grade ASC, 
        ws.is_special ASC
    `;

    const { rows } = await pool.query(query, params);
    return rows;
  },
};

module.exports = ReportModel;
