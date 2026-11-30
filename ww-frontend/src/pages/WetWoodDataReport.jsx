import { useState, useEffect, useCallback, useRef } from 'react';
import Swal from 'sweetalert2';
import apiFetch from '../services/apiFetch';
import DatePicker from 'react-datepicker';
import 'react-datepicker/dist/react-datepicker.css';
import { th } from 'date-fns/locale';
import { format, parseISO } from 'date-fns';

export default function WetWoodDataReport() {
  const todayStr = format(new Date(), 'yyyy-MM-dd');
  const [filters, setFilters] = useState({
    branch_id: '',
    branch_name: '',
    start_date: todayStr,
    end_date: todayStr,
    store_code_start: '',
    store_code_end: ''
  });
  const filtersRef = useRef(filters);
  filtersRef.current = filters;

  const [branches, setBranches] = useState([]);
  const [rows, setRows] = useState([]);
  const [grandTotal, setGrandTotal] = useState({ total_amount: 0, total_volumn: 0 });
  const [isLoading, setIsLoading] = useState(false);

  // Server-Side Pagination
  const [page, setPage] = useState(1);
  const [limit, setLimit] = useState(20);
  const [total, setTotal] = useState(0);
  const [totalPages, setTotalPages] = useState(1);
  const [hasSearched, setHasSearched] = useState(false);

  useEffect(() => {
    const fetchBranches = async () => {
      try {
        const res = await apiFetch(`/branches/allowed?menu=${window.location.pathname}`);
        if (res?.success) {
          const validBranches = res.data.filter(b => b.id !== 0);
          setBranches(validBranches);
          if (validBranches.length > 0) {
            setFilters(prev => ({
              ...prev,
              branch_id: validBranches[0].id,
              branch_name: validBranches[0].branch_name
            }));
          }
        }
      } catch (error) {
        console.error('Error fetching branches:', error);
      }
    };
    fetchBranches();
  }, []);

  const handleFilterChange = (e) => setFilters({ ...filters, [e.target.name]: e.target.value });
  const handleDateChange = (date, name) => {
    if (date) setFilters({ ...filters, [name]: format(date, 'yyyy-MM-dd') });
  };
  const handleBranchChange = (e) => {
    const selectedIndex = e.target.options.selectedIndex;
    const branchName = e.target.options[selectedIndex].text;
    setFilters({ ...filters, branch_id: e.target.value, branch_name: branchName });
  };

  const getSwalTheme = () => {
    const isDark = document.documentElement.classList.contains('dark');
    return {
      background: isDark ? '#1f2937' : '#ffffff',
      color: isDark ? '#f3f4f6' : '#111827',
    };
  };

  const fetchWetWoods = useCallback(async (targetPage, targetLimit, showEmptyAlert = false) => {
    const currentFilters = filtersRef.current;
    if (!currentFilters.branch_id || !currentFilters.start_date || !currentFilters.end_date) {
      return Swal.fire({ title: 'แจ้งเตือน', text: 'กรุณาระบุสาขาและช่วงวันที่', icon: 'warning', ...getSwalTheme() });
    }

    setIsLoading(true);
    try {
      const queryParams = new URLSearchParams({
        branch_id: String(currentFilters.branch_id),
        start_date: currentFilters.start_date,
        end_date: currentFilters.end_date,
        store_code_start: currentFilters.store_code_start,
        store_code_end: currentFilters.store_code_end,
        page: String(targetPage),
        limit: String(targetLimit)
      }).toString();

      const res = await apiFetch(`/transactions/wet-woods?${queryParams}`);
      if (res?.success) {
        const fetchedRows = res.data || [];
        setRows(fetchedRows);
        setGrandTotal(res.grandTotal || { total_amount: 0, total_volumn: 0 });
        setTotal(res.pagination?.total ?? fetchedRows.length);
        setTotalPages(res.pagination?.totalPages ?? 1);
        if (showEmptyAlert && fetchedRows.length === 0) {
          Swal.fire({ title: 'แจ้งเตือน', text: 'ไม่พบข้อมูลตามเงื่อนไขที่เลือก', icon: 'info', ...getSwalTheme() });
        }
      } else {
        Swal.fire({ title: 'ข้อผิดพลาด', text: res?.message || 'ไม่สามารถดึงข้อมูลได้', icon: 'error', ...getSwalTheme() });
      }
    } catch {
      Swal.fire({ title: 'ข้อผิดพลาด', text: 'ดึงข้อมูลล้มเหลว', icon: 'error', ...getSwalTheme() });
    } finally {
      setIsLoading(false);
    }
  }, []);

  const handleSearch = () => {
    setHasSearched(true);
    if (page !== 1) {
      setPage(1);
    } else {
      fetchWetWoods(1, limit, true);
    }
  };

  useEffect(() => {
    if (!hasSearched) return;
    fetchWetWoods(page, limit, page === 1);
  }, [page, limit, hasSearched, fetchWetWoods]);

  const getPageNumbers = () => {
    const pages = [];
    const maxVisible = 5;
    if (totalPages <= maxVisible + 2) {
      for (let i = 1; i <= totalPages; i++) pages.push(i);
      return pages;
    }
    pages.push(1);
    const start = Math.max(2, page - 1);
    const end = Math.min(totalPages - 1, page + 1);
    if (start > 2) pages.push('...');
    for (let i = start; i <= end; i++) pages.push(i);
    if (end < totalPages - 1) pages.push('...');
    pages.push(totalPages);
    return pages;
  };

  const startItem = total === 0 ? 0 : (page - 1) * limit + 1;
  const endItem = Math.min(total, page * limit);

  return (
    <div className="p-4 md:p-6 max-w-7xl mx-auto flex flex-col min-h-[80vh]">

      {/* ส่วนค้นหา */}
      <div className="relative z-20 bg-white dark:bg-gray-800 p-6 rounded-2xl shadow-sm border border-gray-100 dark:border-gray-700 mb-6 transition-colors duration-300">
        <h2 className="text-xl font-bold text-gray-800 dark:text-white mb-4 flex items-center gap-2">
          <i className="fas fa-search text-teal-600 dark:text-teal-400"></i> ตรวจสอบข้อมูลไม้เปียก
        </h2>
        <div className="grid grid-cols-1 md:grid-cols-5 gap-4">
          <div>
            <label className="block text-xs font-semibold mb-1 text-gray-700 dark:text-gray-300">สาขา <span className="text-red-500">*</span></label>
            <select
              name="branch_id"
              value={filters.branch_id}
              onChange={handleBranchChange}
              disabled={branches.length <= 1}
              title={branches.length <= 1 ? 'คุณมีสิทธิ์เข้าถึงเฉพาะสาขานี้' : ''}
              className="w-full border dark:border-gray-600 rounded-lg p-2 text-sm outline-none bg-gray-50 dark:bg-gray-700 text-gray-900 dark:text-gray-100 focus:border-teal-500 transition-colors disabled:bg-gray-200 dark:disabled:bg-gray-800 disabled:text-gray-500 dark:disabled:text-gray-400 disabled:border-gray-300 dark:disabled:border-gray-700 disabled:cursor-not-allowed disabled:opacity-75"
            >
              <option value="">-- เลือกสาขา --</option>
              {branches.map(b => (
                <option key={b.id} value={b.id}>{b.branch_code} - {b.branch_name}</option>
              ))}
            </select>
          </div>
          <div className="flex flex-col">
            <label className="block text-xs font-semibold mb-1 text-gray-700 dark:text-gray-300">วันที่ผลิต (เริ่ม) <span className="text-red-500">*</span></label>
            <DatePicker
              selected={filters.start_date ? parseISO(filters.start_date) : null}
              onChange={(date) => handleDateChange(date, 'start_date')}
              dateFormat="dd/MM/yyyy" locale={th}
              className="w-full border dark:border-gray-600 rounded-lg p-2 text-sm outline-none focus:border-teal-500 bg-white dark:bg-gray-700 text-gray-900 dark:text-gray-100 transition-colors"
            />
          </div>
          <div className="flex flex-col">
            <label className="block text-xs font-semibold mb-1 text-gray-700 dark:text-gray-300">วันที่ผลิต (สิ้นสุด) <span className="text-red-500">*</span></label>
            <DatePicker
              selected={filters.end_date ? parseISO(filters.end_date) : null}
              onChange={(date) => handleDateChange(date, 'end_date')}
              dateFormat="dd/MM/yyyy" locale={th}
              className="w-full border dark:border-gray-600 rounded-lg p-2 text-sm outline-none focus:border-teal-500 bg-white dark:bg-gray-700 text-gray-900 dark:text-gray-100 transition-colors"
            />
          </div>
          <div>
            <label className="block text-xs font-semibold mb-1 text-gray-700 dark:text-gray-300">สโตร์เริ่มต้น (เช่น 21)</label>
            <input
              type="text" name="store_code_start" value={filters.store_code_start} onChange={handleFilterChange}
              placeholder="เว้นว่างเพื่อดึงทั้งหมด"
              className="w-full border dark:border-gray-600 rounded-lg p-2 text-sm outline-none focus:border-teal-500 bg-white dark:bg-gray-700 text-gray-900 dark:text-gray-100 transition-colors"
            />
          </div>
          <div>
            <label className="block text-xs font-semibold mb-1 text-gray-700 dark:text-gray-300">สโตร์สิ้นสุด (เช่น 21/02)</label>
            <input
              type="text" name="store_code_end" value={filters.store_code_end} onChange={handleFilterChange}
              placeholder="เว้นว่างเพื่อดึงทั้งหมด"
              className="w-full border dark:border-gray-600 rounded-lg p-2 text-sm outline-none focus:border-teal-500 bg-white dark:bg-gray-700 text-gray-900 dark:text-gray-100 transition-colors"
            />
          </div>
        </div>

        <div className="mt-6 flex justify-end">
          <button onClick={handleSearch} disabled={isLoading} className="bg-teal-600 hover:bg-teal-700 text-white px-6 py-2 rounded-lg font-semibold shadow flex items-center gap-2 transition-colors">
            {isLoading ? <i className="fas fa-spinner fa-spin"></i> : <i className="fas fa-search"></i>} ค้นหาข้อมูล
          </button>
        </div>
      </div>

      {/* ตารางแสดงผล (รูปแบบเดียวกับหน้าตรวจสอบไม้เลื่อย) */}
      <div className="bg-white dark:bg-gray-800 rounded-2xl shadow-sm border border-gray-100 dark:border-gray-700 flex-1 overflow-hidden flex flex-col transition-colors duration-300">
        <div className="overflow-x-auto flex-1 custom-scrollbar">
          <table className="w-full text-sm text-left whitespace-nowrap">
            <thead className="bg-gray-50 dark:bg-gray-700 text-gray-700 dark:text-gray-300 sticky top-0 z-10">
              <tr>
                <th className="px-4 py-3 border-b dark:border-gray-600 text-center">ลำดับ</th>
                <th className="px-4 py-3 border-b dark:border-gray-600">วันที่ผลิต</th>
                <th className="px-4 py-3 border-b dark:border-gray-600">บาร์โค้ด (QR)</th>
                <th className="px-4 py-3 border-b dark:border-gray-600 text-center">รหัสสโตร์</th>
                <th className="px-4 py-3 border-b dark:border-gray-600">รหัสสินค้า</th>
                <th className="px-4 py-3 border-b dark:border-gray-600">รหัสลูกค้า</th>
                <th className="px-4 py-3 border-b dark:border-gray-600 text-right">จำนวนท่อน</th>
                <th className="px-4 py-3 border-b dark:border-gray-600 text-right">ปริมาตร (ลบ.ฟุต)</th>
              </tr>
            </thead>
            <tbody className="text-gray-800 dark:text-gray-200">
              {isLoading ? (
                <tr>
                  <td colSpan="8" className="text-center py-8 text-gray-500 dark:text-gray-400">
                    <i className="fas fa-spinner fa-spin mr-2 text-teal-600"></i> กำลังโหลดข้อมูล...
                  </td>
                </tr>
              ) : rows.length === 0 ? (
                <tr>
                  <td colSpan="8" className="text-center py-8 text-gray-500 dark:text-gray-400">
                    ไม่พบข้อมูล
                  </td>
                </tr>
              ) : (
                <>
                  {rows.map((row, idx) => (
                    <tr key={row.id ?? `${row.barcode_id}-${idx}`} className="border-b dark:border-gray-700 hover:bg-teal-50/50 dark:hover:bg-gray-700/50 transition-colors">
                      <td className="px-4 py-3 text-center text-gray-500 dark:text-gray-400">{(page - 1) * limit + idx + 1}</td>
                      <td className="px-4 py-3">{new Date(row.produce_date).toLocaleDateString('th-TH')}</td>
                      <td className="px-4 py-3 font-mono text-xs">{row.barcode_id}</td>
                      <td className="px-4 py-3 text-center font-semibold text-teal-700 dark:text-teal-400">{row.wet_wood_code || '-'}</td>
                      <td className="px-4 py-3">{row.wood_code || '-'}</td>
                      <td className="px-4 py-3">{row.companies_name || '-'}</td>
                      <td className="px-4 py-3 text-right">{Number(row.amount).toLocaleString()}</td>
                      <td className="px-4 py-3 text-right font-semibold text-teal-600 dark:text-teal-400">{Number(row.volumn).toFixed(4)}</td>
                    </tr>
                  ))}
                  {page === totalPages && (
                    <tr className="bg-gray-100 dark:bg-gray-700 font-bold border-t-2 border-gray-300 dark:border-gray-600">
                      <td colSpan="6" className="px-4 py-3 text-right text-gray-800 dark:text-gray-100">ยอดรวมสุทธิทั้งหมด :</td>
                      <td className="px-4 py-3 text-right text-gray-900 dark:text-white">{Number(grandTotal.total_amount).toLocaleString()}</td>
                      <td className="px-4 py-3 text-right text-teal-700 dark:text-teal-300">{Number(grandTotal.total_volumn).toFixed(4)}</td>
                    </tr>
                  )}
                </>
              )}
            </tbody>
          </table>
        </div>

        {/* Pagination Bar */}
        <div className="px-4 py-3 border-t border-gray-200 dark:border-gray-700 bg-gray-50/70 dark:bg-gray-900/40 flex flex-col sm:flex-row items-center justify-between gap-3 text-sm text-gray-600 dark:text-gray-300">
          <div className="flex items-center gap-3">
            <span>
              แสดง <span className="font-semibold">{startItem}–{endItem}</span> จากทั้งหมด{' '}
              <span className="font-semibold">{total}</span> รายการ
            </span>
            <select
              value={limit}
              onChange={(e) => {
                setLimit(Number(e.target.value));
                setPage(1);
              }}
              className="px-2.5 py-1 border border-gray-300 dark:border-gray-600 rounded-lg bg-white dark:bg-gray-800 text-gray-700 dark:text-gray-200 outline-none focus:ring-2 focus:ring-teal-500 text-xs"
            >
              <option value={10}>10 / หน้า</option>
              <option value={20}>20 / หน้า</option>
              <option value={50}>50 / หน้า</option>
              <option value={100}>100 / หน้า</option>
            </select>
          </div>

          <div className="flex items-center gap-1">
            <button
              type="button"
              onClick={() => setPage(1)}
              disabled={page <= 1 || isLoading}
              className="px-2.5 py-1.5 rounded-lg border border-gray-300 dark:border-gray-600 bg-white dark:bg-gray-800 hover:bg-gray-100 dark:hover:bg-gray-700 disabled:opacity-40 disabled:cursor-not-allowed transition"
              title="หน้าแรก"
            >
              <i className="fas fa-angle-double-left text-xs"></i>
            </button>
            <button
              type="button"
              onClick={() => setPage((p) => Math.max(1, p - 1))}
              disabled={page <= 1 || isLoading}
              className="px-2.5 py-1.5 rounded-lg border border-gray-300 dark:border-gray-600 bg-white dark:bg-gray-800 hover:bg-gray-100 dark:hover:bg-gray-700 disabled:opacity-40 disabled:cursor-not-allowed transition"
              title="ก่อนหน้า"
            >
              <i className="fas fa-angle-left text-xs"></i>
            </button>

            {getPageNumbers().map((p, idx) =>
              p === '...' ? (
                <span key={`ellipsis-${idx}`} className="px-2 text-gray-400">
                  ...
                </span>
              ) : (
                <button
                  key={p}
                  type="button"
                  onClick={() => setPage(p)}
                  disabled={isLoading}
                  className={`min-w-[32px] px-2.5 py-1 rounded-lg border text-xs font-medium transition ${
                    p === page
                      ? 'bg-teal-600 border-teal-600 text-white shadow-sm'
                      : 'border-gray-300 dark:border-gray-600 bg-white dark:bg-gray-800 hover:bg-gray-100 dark:hover:bg-gray-700'
                  }`}
                >
                  {p}
                </button>
              )
            )}

            <button
              type="button"
              onClick={() => setPage((p) => Math.min(totalPages, p + 1))}
              disabled={page >= totalPages || isLoading}
              className="px-2.5 py-1.5 rounded-lg border border-gray-300 dark:border-gray-600 bg-white dark:bg-gray-800 hover:bg-gray-100 dark:hover:bg-gray-700 disabled:opacity-40 disabled:cursor-not-allowed transition"
              title="ถัดไป"
            >
              <i className="fas fa-angle-right text-xs"></i>
            </button>
            <button
              type="button"
              onClick={() => setPage(totalPages)}
              disabled={page >= totalPages || isLoading}
              className="px-2.5 py-1.5 rounded-lg border border-gray-300 dark:border-gray-600 bg-white dark:bg-gray-800 hover:bg-gray-100 dark:hover:bg-gray-700 disabled:opacity-40 disabled:cursor-not-allowed transition"
              title="หน้าสุดท้าย"
            >
              <i className="fas fa-angle-double-right text-xs"></i>
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
