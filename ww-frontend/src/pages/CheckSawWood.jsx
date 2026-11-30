import { useState, useEffect, useCallback, useRef } from 'react';
import Swal from 'sweetalert2';
import apiFetch from '../services/apiFetch';
import escapeHtml from '../utils/escapeHtml';
import useMasterOptions from '../hooks/useMasterOptions';

import DatePicker from 'react-datepicker';
import 'react-datepicker/dist/react-datepicker.css';
import { th } from 'date-fns/locale';
import { format, parseISO } from 'date-fns';
import Select from 'react-select'; 

export default function CheckSawWood() {
  const [branches, setBranches] = useState([]);
  const [data, setData] = useState([]);
  const [isLoading, setIsLoading] = useState(false);

  // Server-Side Pagination
  const [page, setPage] = useState(1);
  const [limit, setLimit] = useState(20);
  const [total, setTotal] = useState(0);
  const [totalPages, setTotalPages] = useState(1);
  const [hasSearched, setHasSearched] = useState(false);

  // State สำหรับ Filters
  const todayStr = format(new Date(), 'yyyy-MM-dd');
  const [filters, setFilters] = useState({
    branch_id: '',
    start_date: todayStr,
    end_date: todayStr,
    transaction_type_id: '',
    log_wood_type_id: '',
    log_wood_eval_size_id: '',
    ws_customer_id: '',
    saw_time_id: '',
    saw_wood_types_code: ''
  });
  const filtersRef = useRef(filters);
  filtersRef.current = filters;

  // State สำหรับจับข้อความค้นหาในช่องเจ้าหนี้ (รถไม้)
  const [truckSearchText, setTruckSearchText] = useState('');

  const { options, isLoadingOptions } = useMasterOptions(filters.branch_id);

  // เช็คสถานะโหมดมืด ณ ตอนที่ Render Component
  const isDark = document.documentElement.classList.contains('dark');

  useEffect(() => {
    fetchBranches();
  }, []);

  const fetchBranches = async () => {
    try {
      const currentPath = window.location.pathname;
      const res = await apiFetch(`/branches/allowed?menu=${currentPath}`);
      if (res?.success) {
        const validBranches = res.data.filter(b => b.id !== 0);
        setBranches(validBranches);
        if (validBranches.length > 0) {
          setFilters(prev => ({ ...prev, branch_id: validBranches[0].id }));
        }
      }
    } catch (error) {
      console.error('Error fetching branches:', error);
    }
  };

  const handleFilterChange = (e) => {
    setFilters({ ...filters, [e.target.name]: e.target.value });
  };

  const handleDateChange = (date, name) => {
    if (date) {
      setFilters({ ...filters, [name]: format(date, 'yyyy-MM-dd') });
    }
  };

  // ฟังก์ชันดึง Theme สีสำหรับ SweetAlert2
  const getSwalTheme = () => {
    const darkTheme = document.documentElement.classList.contains('dark');
    return {
      background: darkTheme ? '#1f2937' : '#ffffff',
      color: darkTheme ? '#f3f4f6' : '#111827',
    };
  };

  const fetchSawWoods = useCallback(async (targetPage, targetLimit, showEmptyAlert = false) => {
    const themeParams = getSwalTheme();
    const currentFilters = filtersRef.current;
    if (!currentFilters.branch_id || !currentFilters.start_date || !currentFilters.end_date) {
      return Swal.fire({ ...themeParams, title: 'แจ้งเตือน', text: 'กรุณาเลือกสาขาและช่วงวันที่ให้ครบถ้วน', icon: 'warning', confirmButtonColor: '#3b82f6' });
    }

    setIsLoading(true);
    try {
      const queryParams = new URLSearchParams({
        ...currentFilters,
        page: String(targetPage),
        limit: String(targetLimit)
      }).toString();
      const res = await apiFetch(`/transactions/saw-woods?${queryParams}`);
      if (res?.success) {
        const rows = res.data || [];
        setData(rows);
        setTotal(res.pagination?.total ?? rows.length);
        setTotalPages(res.pagination?.totalPages ?? 1);
        if (showEmptyAlert && rows.length === 0) {
          Swal.fire({ ...themeParams, title: 'แจ้งเตือน', text: 'ไม่พบข้อมูลในช่วงเวลาที่เลือก', icon: 'info', confirmButtonColor: '#3b82f6' });
        }
      } else {
        Swal.fire({ ...themeParams, title: 'ข้อผิดพลาด', text: res?.message || 'ไม่สามารถดึงข้อมูลได้', icon: 'error', confirmButtonColor: '#3b82f6' });
      }
    } catch (error) {
      Swal.fire({ ...themeParams, title: 'ข้อผิดพลาด', text: 'เชื่อมต่อเซิร์ฟเวอร์ล้มเหลว', icon: 'error', confirmButtonColor: '#3b82f6' });
    } finally {
      setIsLoading(false);
    }
  }, []);

  const handleSearch = () => {
    setHasSearched(true);
    if (page !== 1) {
      setPage(1);
    } else {
      fetchSawWoods(1, limit, true);
    }
  };

  useEffect(() => {
    if (!hasSearched) return;
    fetchSawWoods(page, limit, page === 1);
  }, [page, limit, hasSearched, fetchSawWoods]);

  const viewDetails = async (barcode_id) => {
    const themeParams = getSwalTheme();
    const isDarkTheme = document.documentElement.classList.contains('dark');
    /*
    Swal.fire({
      ...themeParams,
      title: 'กำลังโหลดข้อมูล...',
      allowOutsideClick: false,
      didOpen: () => Swal.showLoading()
    });
    */
    try {
      const queryParams = new URLSearchParams({
        branch_id: filters.branch_id,
        barcode_id: barcode_id
      }).toString();
      
      const res = await apiFetch(`/transactions/saw-woods?${queryParams}`);
      
      if (res?.success) {
        const items = res.data;
        let htmlTable = `
          <div class="overflow-x-auto mt-4 max-h-[60vh] custom-scrollbar">
            <table class="w-full text-sm text-left border ${isDarkTheme ? 'border-gray-700' : 'border-gray-200'}">
              <thead class="${isDarkTheme ? 'bg-gray-700 text-gray-200' : 'bg-gray-100 text-gray-800'} sticky top-0">
                <tr>
                  <th class="p-2 border ${isDarkTheme ? 'border-gray-600' : ''}">รหัสไม้</th>
                  <th class="p-2 border ${isDarkTheme ? 'border-gray-600' : ''}">เกรด</th>
                  <th class="p-2 border ${isDarkTheme ? 'border-gray-600' : ''}">จำนวน</th>
                  <th class="p-2 border ${isDarkTheme ? 'border-gray-600' : ''}">ปริมาตร</th>
                  <th class="p-2 border ${isDarkTheme ? 'border-gray-600' : ''}">ราคาสุทธิ</th>
                </tr>
              </thead>
              <tbody class="${isDarkTheme ? 'text-gray-200' : 'text-gray-800'}">
                ${items.map(item => `
                  <tr class="border-b ${isDarkTheme ? 'border-gray-700 hover:bg-gray-600/50' : 'hover:bg-gray-50'}">
                    <td class="p-2 border ${isDarkTheme ? 'border-gray-700' : ''}">${escapeHtml(item.wood_code || '-')}</td>
                    <td class="p-2 border ${isDarkTheme ? 'border-gray-700' : ''}">${escapeHtml(item.grade || '-')}</td>
                    <td class="p-2 border ${isDarkTheme ? 'border-gray-700' : ''} text-right">${escapeHtml(item.amount)}</td>
                    <td class="p-2 border ${isDarkTheme ? 'border-gray-700' : ''} text-right">${escapeHtml(item.volumn)}</td>
                    <td class="p-2 border ${isDarkTheme ? 'border-gray-700' : ''} text-right ${isDarkTheme ? 'text-blue-400' : 'text-blue-600'} font-semibold">${Number(item.net_price).toLocaleString()}</td>
                  </tr>
                `).join('')}
              </tbody>
            </table>
          </div>
        `;

        Swal.fire({
          ...themeParams,
          title: `<span class="text-lg">รายละเอียด Barcode: <span class="${isDarkTheme ? 'text-blue-400' : 'text-blue-600'}">${escapeHtml(barcode_id)}</span></span>`,
          html: htmlTable,
          width: '800px',
          showCloseButton: true,
          confirmButtonText: 'ปิด',
          confirmButtonColor: '#3b82f6'
        });
      }
    } catch (error) {
      Swal.fire({ ...themeParams, title: 'ข้อผิดพลาด', text: 'ดึงรายละเอียดล้มเหลว', icon: 'error', confirmButtonColor: '#3b82f6' });
    }
  };

  const allTruckOptions = options.truckCompanies ? options.truckCompanies.map(item => ({
    value: item.id,
    label: `${item.code} - ${item.name}`
  })) : [];
  
  const displayTruckOptions = allTruckOptions
    .filter(opt => opt.label.toLowerCase().includes(truckSearchText.toLowerCase()))
    .slice(0, 50);

  const selectedTruck = allTruckOptions.find(opt => String(opt.value) === String(filters.ws_customer_id)) || null;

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
          <i className="fas fa-search text-blue-600 dark:text-blue-400"></i> ตรวจสอบข้อมูลไม้เลื่อย
        </h2>
        
        <div className="grid grid-cols-1 md:grid-cols-3 lg:grid-cols-4 gap-4">
          <div>
            <label className="block text-xs font-semibold text-gray-700 dark:text-gray-300 mb-1">สาขา <span className="text-red-500">*</span></label>
            <select
              name="branch_id"
              value={filters.branch_id}
              onChange={handleFilterChange}
              disabled={branches.length <= 1}
              title={branches.length <= 1 ? 'คุณมีสิทธิ์เข้าถึงเฉพาะสาขานี้' : ''}
              className="w-full border border-gray-300 dark:border-gray-600 bg-gray-50 dark:bg-gray-700 text-gray-900 dark:text-gray-100 rounded-lg p-2 text-sm outline-none focus:ring-1 focus:ring-blue-500 transition-colors duration-300 disabled:bg-gray-200 dark:disabled:bg-gray-800 disabled:text-gray-500 dark:disabled:text-gray-400 disabled:border-gray-300 dark:disabled:border-gray-700 disabled:cursor-not-allowed disabled:opacity-75"
            >
              <option value="">-- เลือกสาขา --</option>
              {branches.map(b => <option key={b.id} value={b.id}>{b.branch_code} - {b.branch_name}</option>)}
            </select>
          </div>
          
          <div className="flex flex-col">
            <label className="block text-xs font-semibold text-gray-700 dark:text-gray-300 mb-1">วันที่เริ่มต้น <span className="text-red-500">*</span></label>
            <DatePicker
              selected={filters.start_date ? parseISO(filters.start_date) : null}
              onChange={(date) => handleDateChange(date, 'start_date')}
              dateFormat="dd/MM/yyyy"
              locale={th}
              className="w-full border border-gray-300 dark:border-gray-600 bg-gray-50 dark:bg-gray-700 text-gray-900 dark:text-gray-100 placeholder-gray-400 dark:placeholder-gray-500 rounded-lg p-2 text-sm outline-none focus:border-blue-500 transition-colors duration-300"
              placeholderText="วว/ดด/ปปปป"
              wrapperClassName="w-full"
            />
          </div>
          
          <div className="flex flex-col">
            <label className="block text-xs font-semibold text-gray-700 dark:text-gray-300 mb-1">วันที่สิ้นสุด <span className="text-red-500">*</span></label>
            <DatePicker
              selected={filters.end_date ? parseISO(filters.end_date) : null}
              onChange={(date) => handleDateChange(date, 'end_date')}
              dateFormat="dd/MM/yyyy"
              locale={th}
              className="w-full border border-gray-300 dark:border-gray-600 bg-gray-50 dark:bg-gray-700 text-gray-900 dark:text-gray-100 placeholder-gray-400 dark:placeholder-gray-500 rounded-lg p-2 text-sm outline-none focus:border-blue-500 transition-colors duration-300"
              placeholderText="วว/ดด/ปปปป"
              wrapperClassName="w-full"
            />
          </div>
          
          <div>
            <label className="block text-xs font-semibold text-gray-700 dark:text-gray-300 mb-1">รหัสประเภทไม้เลื่อย (Code)</label>
            <input type="text" name="saw_wood_types_code" value={filters.saw_wood_types_code} onChange={handleFilterChange} placeholder="ระบุโค้ด (ถ้ามี)" className="w-full border border-gray-300 dark:border-gray-600 bg-gray-50 dark:bg-gray-700 text-gray-900 dark:text-gray-100 placeholder-gray-400 dark:placeholder-gray-500 rounded-lg p-2 text-sm outline-none focus:ring-1 focus:ring-blue-500 transition-colors duration-300" />
          </div>
          
          <div>
            <label className="block text-xs font-semibold text-gray-700 dark:text-gray-300 mb-1">ประเภทการชั่ง</label>
            <select name="transaction_type_id" value={filters.transaction_type_id} onChange={handleFilterChange} disabled={isLoadingOptions} className="w-full border border-gray-300 dark:border-gray-600 bg-gray-50 dark:bg-gray-700 text-gray-900 dark:text-gray-100 rounded-lg p-2 text-sm outline-none disabled:opacity-60 transition-colors duration-300">
              <option value="">-- ทั้งหมด --</option>
              {options.transactionTypes.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
            </select>
          </div>
          <div>
            <label className="block text-xs font-semibold text-gray-700 dark:text-gray-300 mb-1">ประเภทไม้ท่อน</label>
            <select name="log_wood_type_id" value={filters.log_wood_type_id} onChange={handleFilterChange} disabled={isLoadingOptions} className="w-full border border-gray-300 dark:border-gray-600 bg-gray-50 dark:bg-gray-700 text-gray-900 dark:text-gray-100 rounded-lg p-2 text-sm outline-none disabled:opacity-60 transition-colors duration-300">
              <option value="">-- ทั้งหมด --</option>
              {options.logWoodTypes.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
            </select>
          </div>
          <div>
            <label className="block text-xs font-semibold text-gray-700 dark:text-gray-300 mb-1">กลุ่มไม้ท่อน</label>
            <select name="log_wood_eval_size_id" value={filters.log_wood_eval_size_id} onChange={handleFilterChange} disabled={isLoadingOptions} className="w-full border border-gray-300 dark:border-gray-600 bg-gray-50 dark:bg-gray-700 text-gray-900 dark:text-gray-100 rounded-lg p-2 text-sm outline-none disabled:opacity-60 transition-colors duration-300">
              <option value="">-- ทั้งหมด --</option>
              {options.logWoodEvalSizes.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
            </select>
          </div>
          
          <div className="flex flex-col z-20">
            <label className="block text-xs font-semibold text-gray-700 dark:text-gray-300 mb-1">เจ้าหนี้ (รถไม้)</label>
            <Select
              options={displayTruckOptions}
              value={selectedTruck}
              onInputChange={(inputValue, { action }) => {
                if (action === 'input-change') setTruckSearchText(inputValue);
              }}
              onMenuClose={() => setTruckSearchText('')} 
              onChange={(selected) => handleFilterChange({
                target: { name: 'ws_customer_id', value: selected ? selected.value : '' }
              })}
              filterOption={null} 
              isDisabled={isLoadingOptions}
              isClearable
              isSearchable
              placeholder="-- ค้นหา / ทั้งหมด --"
              noOptionsMessage={() => "ไม่พบข้อมูล (หรือพิมพ์คำค้นหาเพิ่มเติม)"}
              menuPortalTarget={document.body}
              styles={{
                control: (base) => ({
                  ...base,
                  minHeight: '38px',
                  borderRadius: '0.5rem',
                  borderColor: isDark ? '#4b5563' : '#e5e7eb',
                  backgroundColor: isDark ? '#374151' : '#f9fafb',
                  color: isDark ? '#f3f4f6' : '#111827',
                  fontSize: '0.875rem',
                  boxShadow: 'none',
                  '&:hover': { borderColor: isDark ? '#6b7280' : '#d1d5db' }
                }),
                singleValue: (base) => ({ ...base, color: isDark ? '#f3f4f6' : '#111827' }),
                input: (base) => ({ ...base, color: isDark ? '#f3f4f6' : '#111827' }),
                menuPortal: (base) => ({ ...base, zIndex: 9999 }),
                menu: (base) => ({ ...base, backgroundColor: isDark ? '#1f2937' : '#ffffff', fontSize: '0.875rem' }),
                option: (base, state) => ({
                  ...base,
                  backgroundColor: state.isFocused ? (isDark ? '#374151' : '#f3f4f6') : 'transparent',
                  color: isDark ? '#f3f4f6' : '#111827',
                  '&:active': { backgroundColor: isDark ? '#4b5563' : '#e5e7eb' }
                }),
              }}
            />
          </div>

          <div>
            <label className="block text-xs font-semibold text-gray-700 dark:text-gray-300 mb-1">กะการทำงาน (เวลา)</label>
            <select name="saw_time_id" value={filters.saw_time_id} onChange={handleFilterChange} disabled={isLoadingOptions} className="w-full border border-gray-300 dark:border-gray-600 bg-gray-50 dark:bg-gray-700 text-gray-900 dark:text-gray-100 rounded-lg p-2 text-sm outline-none disabled:opacity-60 transition-colors duration-300">
              <option value="">-- ทั้งหมด --</option>
              {options.sawTimes.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
            </select>
          </div>
        </div>
        <div className="mt-6 flex justify-end">
          <button onClick={handleSearch} disabled={isLoading} className="bg-blue-600 hover:bg-blue-700 text-white px-6 py-2 rounded-lg font-semibold shadow flex items-center gap-2">
            {isLoading ? <i className="fas fa-spinner fa-spin"></i> : <i className="fas fa-search"></i>} ค้นหาข้อมูล
          </button>
        </div>
      </div>

      {/* ตารางแสดงผล */}
      <div className="bg-white dark:bg-gray-800 rounded-2xl shadow-sm border border-gray-100 dark:border-gray-700 flex-1 overflow-hidden flex flex-col transition-colors duration-300">
        <div className="overflow-x-auto flex-1 custom-scrollbar">
          <table className="w-full text-sm text-left whitespace-nowrap">
            <thead className="bg-gray-50 dark:bg-gray-700 text-gray-700 dark:text-gray-300 sticky top-0 z-10">
              <tr>
                <th className="px-4 py-3 border-b dark:border-gray-600">วันที่ผลิต</th>
                <th className="px-4 py-3 border-b dark:border-gray-600">สาขา</th>
                <th className="px-4 py-3 border-b dark:border-gray-600">Barcode</th>
                <th className="px-4 py-3 border-b dark:border-gray-600">รหัสไม้</th>
                <th className="px-4 py-3 border-b dark:border-gray-600 text-center">เกรด</th>
                <th className="px-4 py-3 border-b dark:border-gray-600 text-right">จำนวน</th>
                <th className="px-4 py-3 border-b dark:border-gray-600 text-right">ปริมาตร</th>
                <th className="px-4 py-3 border-b dark:border-gray-600 text-right">ราคาสุทธิ</th>
                <th className="px-4 py-3 border-b dark:border-gray-600 text-center">รายละเอียด</th>
              </tr>
            </thead>
            <tbody className="text-gray-800 dark:text-gray-200">
              {isLoading ? (
                <tr>
                  <td colSpan="9" className="text-center py-8 text-gray-500 dark:text-gray-400">
                    <i className="fas fa-spinner fa-spin mr-2 text-blue-600"></i> กำลังโหลดข้อมูล...
                  </td>
                </tr>
              ) : data.length === 0 ? (
                <tr><td colSpan="9" className="text-center py-8 text-gray-500 dark:text-gray-400">ไม่พบข้อมูล</td></tr>
              ) : (
                data.map((row, index) => (
                  <tr key={row.id ?? `${row.barcode_id}-${index}`} className="border-b dark:border-gray-700 hover:bg-blue-50/50 dark:hover:bg-gray-700/50 transition-colors">
                    <td className="px-4 py-3">{new Date(row.produce_date).toLocaleDateString('th-TH')}</td>
                    <td className="px-4 py-3">{row.branch_code}</td>
                    <td className="px-4 py-3 font-mono text-xs">{row.barcode_id}</td>
                    <td className="px-4 py-3">{row.wood_code || '-'}</td>
                    <td className="px-4 py-3 text-center">{row.grade || '-'}</td>
                    <td className="px-4 py-3 text-right">{row.amount}</td>
                    <td className="px-4 py-3 text-right">{row.volumn}</td>
                    <td className="px-4 py-3 text-right font-semibold text-blue-600 dark:text-blue-400">{Number(row.net_price).toLocaleString()}</td>
                    <td className="px-4 py-3 text-center">
                      <button 
                        onClick={() => viewDetails(row.barcode_id)}
                        className="bg-gray-100 dark:bg-gray-700 hover:bg-gray-200 dark:hover:bg-gray-600 text-gray-700 dark:text-gray-200 px-3 py-1 rounded shadow-sm text-xs transition-colors"
                      >
                        <i className="fas fa-list"></i> ดูทั้งหมด
                      </button>
                    </td>
                  </tr>
                ))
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
              className="px-2.5 py-1 border border-gray-300 dark:border-gray-600 rounded-lg bg-white dark:bg-gray-800 text-gray-700 dark:text-gray-200 outline-none focus:ring-2 focus:ring-blue-500 text-xs"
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
                      ? 'bg-blue-600 border-blue-600 text-white shadow-sm'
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
