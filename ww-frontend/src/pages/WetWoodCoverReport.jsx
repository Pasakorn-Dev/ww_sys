import React, { useState, useEffect } from 'react';
import Swal from 'sweetalert2';
import apiFetch, { API_URL } from '../services/apiFetch';

import DatePicker from 'react-datepicker';
import 'react-datepicker/dist/react-datepicker.css';
import { th } from 'date-fns/locale';
import { format, parseISO } from 'date-fns';

export default function WetWoodCoverReport() {
  const [filters, setFilters] = useState({
    branch_id: '',
    branch_name: '',
    start_date: new Date().toISOString().split('T')[0],
    end_date: new Date().toISOString().split('T')[0],
    wet_wood_type: '',
    report_format: '1'
  });

  const [branches, setBranches] = useState([]);
  const [reportData, setReportData] = useState(null);
  const [isLoading, setIsLoading] = useState(false);
  const [wetWoodTypes, setWetWoodTypes] = useState([]);

  // สถานะสำหรับการจัดการหน้า
  const [currentPage, setCurrentPage] = useState(1);
  const itemsPerPage = 35; // ปรับให้เป็น 35 บรรทัดต่อหน้า (ความสูงเทียบเท่า A4 1 แผ่น)

  useEffect(() => {
    const fetchInitialData = async () => {
      try {
        const currentPath = window.location.pathname;
        const res = await apiFetch(`/branches/allowed?menu=${currentPath}`);
        
        if (res?.success) {
          const validBranches = res.data.filter(b => b.id !== 0);
          setBranches(validBranches);
          if (validBranches.length > 0) {
            setFilters(prev => ({ 
              ...prev, 
              branch_id: validBranches[0].id,
              branch_name: validBranches[0].branch_name
            }));
            
            // ดึงประเภทไม้เปียกของสาขาเริ่มต้น
            fetchWetWoodTypes(validBranches[0].id);
          }
        }
      } catch (error) {
        console.error('Error fetching branches:', error);
      }
    };
    fetchInitialData();
  }, []);

  const fetchWetWoodTypes = async (branchId) => {
      // หมายเหตุ: คุณอาจจะต้องสร้าง API สำหรับดึงประเภทไม้เปียก (master_wet_wood_types) คล้ายๆ กับ masterOptionsController
      // ในที่นี้สมมติว่าคุณมี API นี้นะครับ ถ้ายังไม่มี เราค่อยเพิ่มทีหลังได้ ตอนนี้จะปล่อยว่างไว้ให้กรอกแบบ Text ไปก่อน
  }

  const handleFilterChange = (e) => setFilters({ ...filters, [e.target.name]: e.target.value });

  const handleDateChange = (date, name) => {
    if (date) {
      setFilters({ ...filters, [name]: format(date, 'yyyy-MM-dd') });
    }
  };

  const handleBranchChange = (e) => {
    const selectedIndex = e.target.options.selectedIndex;
    const branchName = e.target.options[selectedIndex].text;
    setFilters({ ...filters, branch_id: e.target.value, branch_name: branchName });
    // fetchWetWoodTypes(e.target.value); // ดึงประเภทไม้เปียกใหม่เมื่อเปลี่ยนสาขา
  };

  const handleSearch = async () => {
    if (!filters.branch_id || !filters.start_date || !filters.end_date) {
      return Swal.fire('แจ้งเตือน', 'กรุณาระบุสาขาและช่วงวันที่', 'warning');
    }
    
    setIsLoading(true);
    try {
      // 💡 เลือก Endpoint ตามรูปแบบรายงาน
      const endpoint = filters.report_format === '2' 
        ? '/reports/wet-wood-cover-format2' 
        : '/reports/wet-wood-cover';

      const queryParams = new URLSearchParams({
        branch_id: filters.branch_id,
        start_date: filters.start_date,
        end_date: filters.end_date,
        wet_wood_type: filters.wet_wood_type
      }).toString();

      const res = await apiFetch(`${endpoint}?${queryParams}`);
      if (res?.success) {
        if (res.data.groups.length === 0) {
          Swal.fire('แจ้งเตือน', 'ไม่พบข้อมูลในช่วงเวลาที่เลือก', 'info');
          setReportData(null);
        } else {
          setReportData(res.data);
          setCurrentPage(1);
        }
      }
    } catch (error) {
      Swal.fire('ข้อผิดพลาด', 'ดึงข้อมูลรายงานล้มเหลว', 'error');
    } finally {
      setIsLoading(false);
    }
  };

  // แปลงข้อมูลทั้งหมดให้อยู่ในรูปแบบ "แถว (Rows)"
  const allRows = [];
  if (reportData) {
    reportData.groups.forEach((group, gIdx) => {
      // 1. หัวตารางกลุ่ม
      allRows.push({ type: 'header', groupName: group.groupName, key: `header-${gIdx}` });
      
      // 2. ข้อมูลแต่ละรายการ
      group.items.forEach((item, iIdx) => {
        allRows.push({ type: 'item', data: item, key: `item-${gIdx}-${iIdx}` });
      });
      
      // 3. สรุปรวมกลุ่ม
      allRows.push({ 
        type: 'footer', 
        groupName: group.groupName, 
        sumAmount: group.sumAmount, 
        sumVolumn: group.sumVolumn, 
        sumNetWage: group.sumNetWage,
        key: `footer-${gIdx}` 
      });
      
      // 4. ช่องว่างคั่นบรรทัด
      allRows.push({ type: 'spacer', key: `spacer-${gIdx}` });
    });

    // 5. บรรทัดยอดรวมทั้งหมด (Grand Total)
    allRows.push({ 
      type: 'grand-total', 
      sumAmount: reportData.groups.reduce((sum, g) => sum + g.sumAmount, 0),
      sumVolumn: reportData.groups.reduce((sum, g) => sum + g.sumVolumn, 0),
      sumNetWage: reportData.groups.reduce((sum, g) => sum + g.sumNetWage, 0),
      key: 'grand-total'
    });
  }

  // ─── ฟังก์ชันโหลด PDF (Blob) ───
  const handleExportPDF = async (isPreview = false) => {
    Swal.fire({
      title: 'กำลังสร้างไฟล์ PDF...',
      html: 'กรุณารอสักครู่ ระบบกำลังประมวลผลข้อมูล',
      allowOutsideClick: false,
      didOpen: () => Swal.showLoading()
    });

    try {
      const q = new URLSearchParams({
        start_date: filters.start_date,
        end_date: filters.end_date,
        branch_id: filters.branch_id,
        wet_wood_type: filters.wet_wood_type,
        report_format: filters.report_format,
        branch_name: filters.branch_name
      }).toString();

      const apiUrl = API_URL;
      
      const res = await fetch(`${apiUrl}/reports/wet-wood-cover/pdf?${q}`, {
        credentials: 'include'
      });

      if (!res.ok) throw new Error('Failed to generate PDF');
      
      const blob = await res.blob();
      const url = window.URL.createObjectURL(blob);
      
      Swal.close();

      if (isPreview) {
        window.open(url, '_blank');
      } else {
        const a = document.createElement('a');
        a.href = url;
        a.download = `Wet_Wood_Cover_${filters.start_date}.pdf`;
        document.body.appendChild(a);
        a.click();
        a.remove();
      }
    } catch (error) {
      console.error(error);
      Swal.fire('ข้อผิดพลาด', 'ไม่สามารถสร้างไฟล์ PDF ได้', 'error');
    }
  };

  // ─── ฟังก์ชันโหลด Excel (Blob) ───
  const handleExportExcel = async () => {
    Swal.fire({
      title: 'กำลังสร้างไฟล์ Excel...',
      html: 'กรุณารอสักครู่ ระบบกำลังประมวลผลข้อมูล',
      allowOutsideClick: false,
      didOpen: () => Swal.showLoading()
    });

    try {
      const q = new URLSearchParams({
        start_date: filters.start_date,
        end_date: filters.end_date,
        branch_id: filters.branch_id,
        wet_wood_type: filters.wet_wood_type,
        report_format: filters.report_format,
        branch_name: filters.branch_name
      }).toString();

      const apiUrl = API_URL;
      
      const res = await fetch(`${apiUrl}/reports/wet-wood-cover/excel?${q}`, {
        credentials: 'include'
      });

      if (!res.ok) throw new Error('Failed to generate Excel');
      
      const blob = await res.blob();
      const url = window.URL.createObjectURL(blob);

      Swal.close();

      const a = document.createElement('a');
      a.href = url;
      a.download = `Wet_Wood_Cover_${filters.start_date}.xlsx`;
      document.body.appendChild(a);
      a.click();
      a.remove();
    } catch (error) {
      console.error(error);
      Swal.fire('ข้อผิดพลาด', 'ไม่สามารถสร้างไฟล์ Excel ได้', 'error');
    }
  };
  // คำนวณหาหน้าปัจจุบันจากจำนวน "บรรทัด"
  const totalPages = Math.ceil(allRows.length / itemsPerPage) || 1;
  const indexOfLastItem = currentPage * itemsPerPage;
  const indexOfFirstItem = indexOfLastItem - itemsPerPage;
  const currentRows = allRows.slice(indexOfFirstItem, indexOfLastItem);

  return (
    <div className="p-4 md:p-6 max-w-5xl mx-auto min-h-screen transition-colors duration-300">
      <div className="bg-white dark:bg-gray-800 p-6 rounded-2xl shadow-sm border border-gray-100 dark:border-gray-700 mb-6 print:hidden transition-colors duration-300">
        <h2 className="text-xl font-bold text-gray-800 dark:text-gray-100 mb-4 flex items-center gap-2">
          <i className="fas fa-file-invoice-dollar text-teal-600 dark:text-teal-400"></i> เงื่อนไขรายงานค่าแรงไม้เปียก (ใบปะหน้า)
        </h2>
        <div className="grid grid-cols-1 md:grid-cols-4 gap-4">
          <div>
            <label className="block text-xs font-semibold mb-1 text-gray-700 dark:text-gray-300">สาขา <span className="text-red-500">*</span></label>
            <select
              name="branch_id"
              value={filters.branch_id}
              onChange={handleBranchChange}
              disabled={branches.length <= 1}
              title={branches.length <= 1 ? 'คุณมีสิทธิ์เข้าถึงเฉพาะสาขานี้' : ''}
              className="w-full border border-gray-300 dark:border-gray-600 rounded-lg p-2 text-sm outline-none bg-gray-50 dark:bg-gray-700 text-gray-900 dark:text-gray-100 focus:border-teal-500 transition-colors disabled:bg-gray-200 dark:disabled:bg-gray-800 disabled:text-gray-500 dark:disabled:text-gray-400 disabled:border-gray-300 dark:disabled:border-gray-700 disabled:cursor-not-allowed disabled:opacity-75"
            >
              <option value="">-- เลือกสาขา --</option>
              {branches.map(b => (
                <option key={b.id} value={b.id}>{b.branch_code} - {b.branch_name}</option>
              ))}
            </select>
          </div>
          <div className="flex flex-col">
            <label className="block text-xs font-semibold mb-1 text-gray-700 dark:text-gray-300">วันที่เริ่มต้น <span className="text-red-500">*</span></label>
            <DatePicker
              selected={filters.start_date ? parseISO(filters.start_date) : null}
              onChange={(date) => handleDateChange(date, 'start_date')}
              dateFormat="dd/MM/yyyy"
              locale={th}
              className="w-full border border-gray-300 dark:border-gray-600 rounded-lg p-2 text-sm outline-none focus:border-teal-500 bg-white dark:bg-gray-700 text-gray-900 dark:text-gray-100 placeholder-gray-400 dark:placeholder-gray-500 transition-colors"
              placeholderText="วว/ดด/ปปปป"
            />
          </div>
          <div className="flex flex-col">
            <label className="block text-xs font-semibold mb-1 text-gray-700 dark:text-gray-300">วันที่สิ้นสุด <span className="text-red-500">*</span></label>
            <DatePicker
              selected={filters.end_date ? parseISO(filters.end_date) : null}
              onChange={(date) => handleDateChange(date, 'end_date')}
              dateFormat="dd/MM/yyyy"
              locale={th}
              className="w-full border border-gray-300 dark:border-gray-600 rounded-lg p-2 text-sm outline-none focus:border-teal-500 bg-white dark:bg-gray-700 text-gray-900 dark:text-gray-100 placeholder-gray-400 dark:placeholder-gray-500 transition-colors"
              placeholderText="วว/ดด/ปปปป"
            />
          </div>
          <div>
            <label className="block text-xs font-semibold mb-1 text-gray-700 dark:text-gray-300">รหัสประเภทไม้ (ถ้ามี)</label>
             {/* หากมี API ดึง Dropdown สามารถเปลี่ยนเป็น <select> ได้ */}
            <input 
                type="text" 
                name="wet_wood_type" 
                value={filters.wet_wood_type} 
                onChange={handleFilterChange} 
                placeholder="เช่น 21 หรือ 21/02"
                className="w-full border border-gray-300 dark:border-gray-600 rounded-lg p-2 text-sm outline-none focus:border-teal-500 bg-white dark:bg-gray-700 text-gray-900 dark:text-gray-100 placeholder-gray-400 dark:placeholder-gray-500 transition-colors"
            />
          </div>
          <div>
            <label className="block text-xs font-semibold mb-1 text-gray-700 dark:text-gray-300">รูปแบบรายงาน</label>
            <select 
              name="report_format" 
              value={filters.report_format} 
              onChange={handleFilterChange} 
              className="w-full border border-teal-300 dark:border-teal-500/60 rounded-lg p-2 text-sm outline-none focus:border-teal-500 font-semibold text-teal-700 dark:text-teal-200 bg-teal-50 dark:bg-gray-700 transition-colors"
            >
              <option value="1" className="bg-white dark:bg-gray-700 text-gray-900 dark:text-gray-100">แบบที่ 1 (จัดกลุ่มตามประเภทไม้)</option>
              <option value="2" className="bg-white dark:bg-gray-700 text-gray-900 dark:text-gray-100">แบบที่ 2 (แยกตามพนักงาน)</option>
            </select>
          </div>
        </div>

        <div className="mt-6 flex flex-wrap justify-between items-center gap-4">
          <button onClick={handleSearch} disabled={isLoading} className="bg-teal-600 hover:bg-teal-700 text-white px-6 py-2 rounded-lg font-semibold shadow">
            {isLoading ? <><i className="fas fa-spinner fa-spin mr-2"></i>กำลังโหลด...</> : <><i className="fas fa-search mr-2"></i>ดึงรายงาน</>}
          </button>
          {reportData && (
            <div className="flex gap-2">
              <button onClick={() => handleExportPDF(true)} className="bg-gray-600 hover:bg-gray-700 text-white px-4 py-2 rounded-lg font-semibold shadow flex items-center gap-2">
                <i className="fas fa-search-plus"></i> ตัวอย่าง PDF
              </button>
              <button onClick={() => handleExportPDF(false)} className="bg-red-600 hover:bg-red-700 text-white px-4 py-2 rounded-lg font-semibold shadow flex items-center gap-2">
                <i className="fas fa-file-pdf"></i> โหลด PDF
              </button>
              <button onClick={handleExportExcel} className="bg-green-600 hover:bg-green-700 text-white px-4 py-2 rounded-lg font-semibold shadow flex items-center gap-2">
                <i className="fas fa-file-excel"></i> โหลด Excel
              </button>
            </div>
          )}
        </div>
      </div>
      {reportData && (
        <div className="bg-white dark:bg-gray-800 text-gray-900 dark:text-gray-100 p-10 rounded-lg shadow-lg border border-gray-200 dark:border-gray-700 overflow-x-auto print:bg-white print:text-black print:shadow-none print:border-none print:p-0 min-h-[1050px] relative flex flex-col justify-between transition-colors duration-300">
          
          <div>
            <div className="text-center mb-8">
              <h1 className="text-xl font-bold">บริษัท วู้ดเวอร์ค จำกัด ({filters.branch_name})</h1>
              <h2 className="text-lg font-semibold mt-1">รายงานค่าแรงไม้เปียก ใบปะหน้า</h2>
              <p className="text-sm mt-1 text-gray-600 dark:text-gray-300 print:text-black">ตั้งแต่วันที่ {new Date(reportData.header.start_date).toLocaleDateString('th-TH')} ถึง {new Date(reportData.header.end_date).toLocaleDateString('th-TH')}</p>
              <p className="text-sm mt-1 text-gray-600 dark:text-gray-300 print:text-black">ประเภทไม้ : {reportData.header.wet_wood_type}</p>
            </div>

            <table className="w-full text-sm border-collapse">
              <thead>
                <tr className="border-y-2 border-gray-800 dark:border-gray-500">
                  <th className="py-2 text-left w-1/4">รหัสสินค้า</th>
                  <th className="py-2 text-right w-1/4">จำนวนท่อน</th>
                  <th className="py-2 text-right w-1/4">ปริมาตร(ลบฟ)</th>
                  <th className="py-2 text-right w-1/4">ค่าแรง</th>
                </tr>
              </thead>
              <tbody>
                {currentRows.map((row) => {
                  if (row.type === 'header') {
                    return (
                      <tr key={row.key}>
                        <td colSpan="4" className="py-2 font-bold text-gray-800 dark:text-gray-100 print:text-black">{row.groupName}</td>
                      </tr>
                    );
                  }
                  if (row.type === 'item') {
                    return (
                      <tr key={row.key} className="hover:bg-gray-50 dark:hover:bg-gray-700/40">
                        <td className="py-1 pl-4">{row.data.wood_code}</td>
                        <td className="py-1 text-right">{Number(row.data.amount).toLocaleString()}</td>
                        <td className="py-1 text-right">{Number(row.data.volumn).toFixed(4)}</td>
                        <td className="py-1 text-right">{Number(row.data.net_wage).toLocaleString(undefined, {minimumFractionDigits: 2})}</td>
                      </tr>
                    );
                  }
                  if (row.type === 'footer') {
                    return (
                      <tr key={row.key} className="border-t border-dotted border-gray-400 dark:border-gray-600 font-semibold text-gray-700 dark:text-gray-300 print:text-black">
                        <td className="py-2">รวม {row.groupName}</td>
                        <td className="py-2 text-right">{row.sumAmount.toLocaleString()}</td>
                        <td className="py-2 text-right">{row.sumVolumn.toFixed(4)}</td>
                        <td className="py-2 text-right">{row.sumNetWage.toLocaleString(undefined, {minimumFractionDigits: 2})}</td>
                      </tr>
                    );
                  }
                  if (row.type === 'spacer') {
                    return <tr key={row.key}><td colSpan="4" className="py-2"></td></tr>;
                  }
                  if (row.type === 'grand-total') {
                    return (
                      <tr key={row.key} className="border-y-2 border-gray-800 dark:border-gray-500 font-bold text-base bg-gray-50 dark:bg-gray-700/60 print:bg-gray-50">
                        <td className="py-3 pl-2">รวมทั้งหมด</td>
                        <td className="py-3 text-right">{row.sumAmount.toLocaleString()}</td>
                        <td className="py-3 text-right">{row.sumVolumn.toFixed(4)}</td>
                        <td className="py-3 text-right pr-2">{row.sumNetWage.toLocaleString(undefined, {minimumFractionDigits: 2})}</td>
                      </tr>
                    );
                  }
                  return null;
                })}
              </tbody>
            </table>
          </div>

          {/* ลายเซ็นต์หน้าสุดท้าย */}
          {currentPage === totalPages && (
            <div className="mt-12 grid grid-cols-2 gap-8 text-center text-sm print:mt-16 pb-8 text-gray-700 dark:text-gray-300 print:text-black">
              <div>
                <p>....................................................................</p>
                <p className="mt-2">ผู้รายงาน</p>
              </div>
              <div>
                <p>....................................................................</p>
                <p className="mt-2">ผู้จัดการโรงงาน</p>
              </div>
            </div>
          )}

          {/* Pagination */}
          {totalPages > 1 && (
            <div className="flex items-center justify-between py-3 border-t border-gray-200 dark:border-gray-700 mt-6 print:hidden">
              <div className="flex flex-wrap justify-between items-center w-full gap-4">
                <div className="flex gap-2">
                  <button onClick={() => setCurrentPage(1)} disabled={currentPage === 1} className={`px-3 py-2 text-sm font-medium rounded-md ${currentPage === 1 ? 'bg-gray-100 dark:bg-gray-700 text-gray-400 dark:text-gray-500 cursor-not-allowed' : 'bg-white dark:bg-gray-700 text-gray-700 dark:text-gray-200 border border-gray-300 dark:border-gray-600 hover:bg-gray-50 dark:hover:bg-gray-600'}`}>« หน้าแรก</button>
                  <button onClick={() => setCurrentPage(prev => Math.max(prev - 1, 1))} disabled={currentPage === 1} className={`px-3 py-2 text-sm font-medium rounded-md ${currentPage === 1 ? 'bg-gray-100 dark:bg-gray-700 text-gray-400 dark:text-gray-500 cursor-not-allowed' : 'bg-white dark:bg-gray-700 text-gray-700 dark:text-gray-200 border border-gray-300 dark:border-gray-600 hover:bg-gray-50 dark:hover:bg-gray-600'}`}>‹ ก่อนหน้า</button>
                </div>

                <div className="flex items-center gap-2">
                  <span className="text-sm text-gray-700 dark:text-gray-300">หน้า</span>
                  <select value={currentPage} onChange={(e) => setCurrentPage(Number(e.target.value))} className="border border-gray-300 dark:border-gray-600 bg-white dark:bg-gray-700 rounded-md py-1 px-2 text-sm outline-none focus:border-teal-500 font-semibold text-teal-700 dark:text-teal-300">
                    {Array.from({ length: totalPages }, (_, i) => i + 1).map(page => (
                      <option key={page} value={page}>{page}</option>
                    ))}
                  </select>
                  <span className="text-sm text-gray-700 dark:text-gray-300">จาก {totalPages}</span>
                </div>

                <div className="flex gap-2">
                  <button onClick={() => setCurrentPage(prev => Math.min(prev + 1, totalPages))} disabled={currentPage === totalPages} className={`px-3 py-2 text-sm font-medium rounded-md ${currentPage === totalPages ? 'bg-gray-100 dark:bg-gray-700 text-gray-400 dark:text-gray-500 cursor-not-allowed' : 'bg-white dark:bg-gray-700 text-gray-700 dark:text-gray-200 border border-gray-300 dark:border-gray-600 hover:bg-gray-50 dark:hover:bg-gray-600'}`}>ถัดไป ›</button>
                  <button onClick={() => setCurrentPage(totalPages)} disabled={currentPage === totalPages} className={`px-3 py-2 text-sm font-medium rounded-md ${currentPage === totalPages ? 'bg-gray-100 dark:bg-gray-700 text-gray-400 dark:text-gray-500 cursor-not-allowed' : 'bg-white dark:bg-gray-700 text-gray-700 dark:text-gray-200 border border-gray-300 dark:border-gray-600 hover:bg-gray-50 dark:hover:bg-gray-600'}`}>หน้าสุดท้าย »</button>
                </div>
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
