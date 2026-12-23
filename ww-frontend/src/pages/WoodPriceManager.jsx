import { useState, useEffect, useRef, useCallback } from 'react';
import Swal from 'sweetalert2';
import apiFetch, { API_URL } from '../services/apiFetch';

export default function WoodPriceManager() {
  // ─── State: ข้อมูลและสิทธิ์ ───
  const [branches, setBranches] = useState([]);
  const [selectedBranch, setSelectedBranch] = useState('');
  const [permissions, setPermissions] = useState({
    can_add: false,
    can_edit: false,
    can_delete: false,
  });
  const canModify = permissions.can_add || permissions.can_edit;

  // ─── State: กรองข้อมูล (Filters) ───
  const [filters, setFilters] = useState({
    thick: '',
    width: '',
    length: '',
    mil: '',
    wood_code: ''
  });

  // ─── State: ตารางสินค้าและการแก้ไข ───
  const [products, setProducts] = useState([]);
  const [isLoading, setIsLoading] = useState(false);
  const [page, setPage] = useState(1);
  const [limit, setLimit] = useState(20);
  const [total, setTotal] = useState(0);
  const [totalPages, setTotalPages] = useState(1);
  
  // เก็บค่าที่ถูกแก้ไข: { [id]: newPrice }
  const [editedPrices, setEditedPrices] = useState({});
  const fileInputRef = useRef(null);
  const filtersRef = useRef(filters);
  filtersRef.current = filters;

  // ─── โหลดข้อมูลเริ่มต้น ───
  useEffect(() => {
    let isMounted = true;

    const fetchInitData = async () => {
      try {
        const currentPath = window.location.pathname;
        const [menuData, branchData] = await Promise.all([
          apiFetch('/menus'),
          apiFetch(`/branches/allowed?menu=${currentPath}`),
        ]);

        if (!isMounted) return;

        if (menuData?.success && Array.isArray(menuData.data)) {
          const currentMenu = menuData.data.find((m) => m.link === currentPath);
          if (currentMenu) {
            setPermissions({
              can_add: Boolean(currentMenu.can_add),
              can_edit: Boolean(currentMenu.can_edit),
              can_delete: Boolean(currentMenu.can_delete),
            });
          }
        }

        if (branchData?.success) {
          setBranches(branchData.data);

          if (branchData.data.length > 0) {
            setSelectedBranch(branchData.data[0].id);
          }
        }
      } catch (error) {
        console.error('Fetch init data error:', error);
      }
    };

    fetchInitData();

    return () => {
      isMounted = false; 
    };
  }, []);

  // ดึงข้อมูลสินค้าตาม Filter (เรียกเมื่อเปลี่ยนสาขา, เปลี่ยนหน้า หรือกดค้นหา)
  const fetchProducts = useCallback(async (targetPage = page, targetLimit = limit) => {
    if (selectedBranch === '' || selectedBranch === 0) return;

    setIsLoading(true);
    try {
      const queryParams = new URLSearchParams({
        branch_id: String(selectedBranch),
        type_id: '1',
        page: String(targetPage),
        limit: String(targetLimit),
        ...filtersRef.current
      }).toString();

      const data = await apiFetch(`/master/wood-prices?${queryParams}`);
      if (data?.success) {
        const rows = data.data || [];
        setProducts(rows);
        setTotal(data.pagination?.total ?? rows.length);
        setTotalPages(data.pagination?.totalPages ?? 1);
      } else {
        Swal.fire({
          icon: 'warning',
          title: 'ถูกปฏิเสธ',
          text: data?.message || 'ไม่สามารถดึงข้อมูลได้',
          confirmButtonColor: '#3b82f6',
          background: document.documentElement.classList.contains('dark') ? '#1f2937' : '#ffffff',
          color: document.documentElement.classList.contains('dark') ? '#f3f4f6' : '#111827'
        });
        setProducts([]);
        setTotal(0);
        setTotalPages(1);
      }
    } catch (error) {
      console.error('Fetch products error:', error);
      Swal.fire('ข้อผิดพลาด', 'ไม่สามารถดึงข้อมูลสินค้าได้', 'error');
    } finally {
      setIsLoading(false);
    }
  }, [selectedBranch, page, limit]);

  // ดึงข้อมูลอัตโนมัติเมื่อเปลี่ยนสาขา, หน้า หรือจำนวนต่อหน้า
  useEffect(() => {
    if (selectedBranch !== '' && selectedBranch !== 0) {
      fetchProducts(page, limit);
    }
  }, [selectedBranch, page, limit, fetchProducts]);

  const handleSearch = () => {
    if (page !== 1) {
      setPage(1);
    } else {
      fetchProducts(1, limit);
    }
  };

  const handleBranchChange = (newBranch) => {
    setEditedPrices({});
    setPage(1);
    setSelectedBranch(newBranch);
  };

  // ─── Handlers ───
  const handleFilterChange = (e) => {
    setFilters({ ...filters, [e.target.name]: e.target.value });
  };

  const handlePriceChange = (id, value) => {
    if (!canModify) return;
    setEditedPrices(prev => ({
      ...prev,
      [id]: value
    }));
  };

  const handleSavePrices = async () => {
    if (!canModify) return;
    const editCount = Object.keys(editedPrices).length;
    if (editCount === 0) return;

    const payload = Object.entries(editedPrices).map(([id, price]) => ({
      id: Number(id),
      unit_price: Number(price)
    }));

    try {
      const data = await apiFetch('/master/wood-prices/bulk-update', {
        method: 'PUT',
        body: JSON.stringify({ prices: payload })
      });

      if (data?.success) {
        Swal.fire({ 
          icon: 'success', 
          title: 'บันทึกสำเร็จ', 
          text: `อัปเดตราคา ${editCount} รายการแล้ว`, 
          timer: 2000, 
          showConfirmButton: false,
          background: document.documentElement.classList.contains('dark') ? '#1f2937' : '#ffffff',
          color: document.documentElement.classList.contains('dark') ? '#f3f4f6' : '#111827'
        });
        setEditedPrices({});
        fetchProducts(page, limit); 
      } else {
        Swal.fire('ข้อผิดพลาด', data?.message || 'ไม่สามารถบันทึกได้', 'error');
      }
    } catch (error) {
      Swal.fire('ระบบขัดข้อง', 'เชื่อมต่อเซิร์ฟเวอร์ไม่ได้', 'error');
    }
  };

  const handleExportExcel = () => {
    window.open(`${API_URL}/master/wood-prices/export?branch_id=${selectedBranch}&type_id=1&paramExport=true`, '_blank');
  };

  const handleImportExcel = async (e) => {
    if (!canModify) {
      e.target.value = null;
      return;
    }
    const file = e.target.files[0];
    if (!file) return;

    const formData = new FormData();
    formData.append('file', file);
    formData.append('branch_id', selectedBranch);

    try {
      Swal.fire({ 
        title: 'กำลังนำเข้าข้อมูล...', 
        allowOutsideClick: false, 
        didOpen: () => Swal.showLoading(),
        background: document.documentElement.classList.contains('dark') ? '#1f2937' : '#ffffff',
        color: document.documentElement.classList.contains('dark') ? '#f3f4f6' : '#111827'
      });
      
      // apiFetch จัดการ cookie + CSRF header + FormData ให้อัตโนมัติ
      const data = await apiFetch('/master/wood-prices/import', {
        method: 'POST',
        body: formData
      });
      if (!data) return;

      if (data.success) {
        Swal.fire({ 
          icon: 'success', 
          title: 'นำเข้าสำเร็จ!', 
          text: `อัปเดตราคา ${data.updated_count} รายการ`, 
          timer: 2500,
          background: document.documentElement.classList.contains('dark') ? '#1f2937' : '#ffffff',
          color: document.documentElement.classList.contains('dark') ? '#f3f4f6' : '#111827'
        });
        fetchProducts();
      } else {
        Swal.fire('เกิดข้อผิดพลาด', data.message, 'error');
      }
    } catch (error) {
      Swal.fire('ระบบขัดข้อง', 'เชื่อมต่อเซิร์ฟเวอร์ไม่ได้', 'error');
    } finally {
      e.target.value = null; 
    }
  };

  const allowedBranches = branches;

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
    <div className="p-4 md:p-6 max-w-7xl mx-auto flex flex-col gap-6 h-full transition-colors duration-300">
      
      {/* Header & Controls */}
      <div className="bg-white dark:bg-gray-800 rounded-xl shadow-sm border border-gray-200 dark:border-gray-700 p-6 transition-colors duration-300">
        <div className="flex flex-col md:flex-row justify-between items-start md:items-center gap-4 mb-6">
          <div>
            <h2 className="text-xl font-bold text-gray-800 dark:text-gray-100">
              <i className="fas fa-tags text-blue-600 dark:text-blue-400 mr-2"></i> จัดการราคาขายไม้เลื่อย
            </h2>
            <p className="text-sm text-gray-500 dark:text-gray-400 mt-1">
              กำหนดราคาสินค้า (Unit Price) แยกตามสาขา สำหรับไม้เลื่อยเท่านั้น
            </p>
          </div>
          
          <div className="flex flex-wrap items-center gap-3">
            <button onClick={handleExportExcel} disabled={selectedBranch === 0 || selectedBranch === ''} 
              className="px-4 py-2 bg-green-50 text-green-700 border border-green-200 hover:bg-green-100 dark:bg-green-900/30 dark:text-green-400 dark:border-green-800 dark:hover:bg-green-900/50 rounded-lg text-sm font-medium transition-colors disabled:opacity-50 disabled:cursor-not-allowed">
              <i className="fas fa-file-excel mr-2"></i> โหลด Template
            </button>
            {canModify && (
              <>
                <input type="file" ref={fileInputRef} onChange={handleImportExcel} accept=".xlsx, .xls" className="hidden" />
                <button onClick={() => fileInputRef.current?.click()} disabled={selectedBranch === 0 || selectedBranch === ''} 
                  className="px-4 py-2 bg-green-600 text-white hover:bg-green-700 dark:hover:bg-green-500 rounded-lg text-sm font-medium shadow-sm transition-colors disabled:opacity-50 disabled:cursor-not-allowed">
                  <i className="fas fa-upload mr-2"></i> นำเข้า Excel
                </button>
              </>
            )}
          </div>
        </div>

        {/* สาขา & Filter */}
        <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-7 gap-4 items-end">
          <div className="md:col-span-2">
            <label className="block text-xs font-semibold text-gray-600 dark:text-gray-300 mb-1">สาขาที่จัดการ</label>
            <select
              value={selectedBranch}
              onChange={(e) => handleBranchChange(e.target.value)}
              disabled={allowedBranches.length <= 1}
              title={allowedBranches.length <= 1 ? 'คุณมีสิทธิ์จัดการเฉพาะสาขานี้' : ''}
              className="w-full bg-gray-50 dark:bg-gray-900 border border-gray-300 dark:border-gray-600 text-gray-800 dark:text-gray-200 text-sm rounded-lg p-2.5 outline-none focus:ring-2 focus:ring-blue-500 transition-colors disabled:bg-gray-200 dark:disabled:bg-gray-800 disabled:text-gray-500 dark:disabled:text-gray-400 disabled:border-gray-300 dark:disabled:border-gray-700 disabled:cursor-not-allowed disabled:opacity-75"
            >
              <option value="" disabled>-- กรุณาเลือกสาขา --</option>
              {allowedBranches.map(b => (
                <option key={b.id} value={b.id} className="bg-white dark:bg-gray-800">{b.branch_code} - {b.branch_name}</option>
              ))}
            </select>
          </div>
          <div>
            <label className="block text-xs font-medium text-gray-600 dark:text-gray-300 mb-1">มิล</label>
            <input type="text" name="mil" value={filters.mil} onChange={handleFilterChange} 
              className="w-full bg-white dark:bg-gray-900 border border-gray-300 dark:border-gray-600 text-gray-800 dark:text-gray-200 text-sm rounded-lg p-2.5 outline-none focus:ring-1 focus:ring-blue-500 placeholder-gray-400 dark:placeholder-gray-500 transition-colors" placeholder="มิล..." />
          </div>
          <div>
            <label className="block text-xs font-medium text-gray-600 dark:text-gray-300 mb-1">หนา</label>
            <input type="text" name="thick" value={filters.thick} onChange={handleFilterChange} 
              className="w-full bg-white dark:bg-gray-900 border border-gray-300 dark:border-gray-600 text-gray-800 dark:text-gray-200 text-sm rounded-lg p-2.5 outline-none focus:ring-1 focus:ring-blue-500 placeholder-gray-400 dark:placeholder-gray-500 transition-colors" placeholder="หนา..." />
          </div>
          <div>
            <label className="block text-xs font-medium text-gray-600 dark:text-gray-300 mb-1">กว้าง</label>
            <input type="text" name="width" value={filters.width} onChange={handleFilterChange} 
              className="w-full bg-white dark:bg-gray-900 border border-gray-300 dark:border-gray-600 text-gray-800 dark:text-gray-200 text-sm rounded-lg p-2.5 outline-none focus:ring-1 focus:ring-blue-500 placeholder-gray-400 dark:placeholder-gray-500 transition-colors" placeholder="กว้าง..." />
          </div>
          <div>
            <label className="block text-xs font-medium text-gray-600 dark:text-gray-300 mb-1">ยาว</label>
            <input type="text" name="length" value={filters.length} onChange={handleFilterChange} 
              className="w-full bg-white dark:bg-gray-900 border border-gray-300 dark:border-gray-600 text-gray-800 dark:text-gray-200 text-sm rounded-lg p-2.5 outline-none focus:ring-1 focus:ring-blue-500 placeholder-gray-400 dark:placeholder-gray-500 transition-colors" placeholder="ยาว..." />
          </div>
          <button onClick={handleSearch} disabled={selectedBranch === '' || selectedBranch === 0 || isLoading} 
            className="w-full px-4 py-2.5 bg-blue-600 text-white rounded-lg text-sm font-medium hover:bg-blue-700 transition-colors disabled:opacity-50 disabled:cursor-not-allowed">
            {isLoading ? <i className="fas fa-spinner fa-spin"></i> : <><i className="fas fa-search mr-2"></i> ค้นหา</>}
          </button>
        </div>
      </div>

      {/* ตารางข้อมูล */}
      <div className="bg-white dark:bg-gray-800 rounded-xl shadow-sm border border-gray-200 dark:border-gray-700 flex-1 flex flex-col overflow-hidden transition-colors duration-300">
        <div className="p-4 border-b border-gray-200 dark:border-gray-700 flex flex-wrap justify-between items-center gap-3 bg-gray-50 dark:bg-gray-800/80 transition-colors duration-300">
          <span className="text-sm font-semibold text-gray-700 dark:text-gray-300">
            รายการสินค้า {total > 0 && <span className="text-blue-600 dark:text-blue-400 ml-1">({total} รายการ)</span>}
          </span>
          {canModify && (
            <button 
              onClick={handleSavePrices} 
              disabled={Object.keys(editedPrices).length === 0}
              className="px-5 py-2 bg-blue-600 hover:bg-blue-700 text-white rounded-lg text-sm font-medium transition-all duration-300 disabled:opacity-50 disabled:cursor-not-allowed shadow-sm flex items-center gap-2"
            >
              <i className="fas fa-save"></i> บันทึกราคาที่แก้ไข 
              {Object.keys(editedPrices).length > 0 && <span className="bg-white text-blue-600 text-xs font-bold px-2 py-0.5 rounded-full ml-1">{Object.keys(editedPrices).length}</span>}
            </button>
          )}
        </div>
        
        <div className="overflow-auto flex-1 custom-scrollbar">
          <table className="w-full text-left border-collapse">
            <thead className="bg-gray-100 dark:bg-gray-900 text-gray-600 dark:text-gray-400 text-xs uppercase sticky top-0 z-10 shadow-[0_1px_2px_rgba(0,0,0,0.05)] dark:shadow-[0_1px_2px_rgba(0,0,0,0.5)] transition-colors duration-300">
              <tr>
                <th className="p-3 font-semibold w-32 border-b dark:border-gray-700">บาร์โค้ด</th>
                <th className="p-3 font-semibold border-b dark:border-gray-700">ขนาด (หนา x กว้าง x ยาว)</th>
                <th className="p-3 font-semibold text-center w-24 border-b dark:border-gray-700">มิล</th>
                <th className="p-3 font-semibold text-right w-32 border-b dark:border-gray-700">{canModify ? 'ราคาเดิม (฿)' : 'ราคา (฿)'}</th>
                {canModify && <th className="p-3 font-semibold w-40 border-b dark:border-gray-700">ราคาใหม่ (฿)</th>}
              </tr>
            </thead>
            <tbody className="text-sm divide-y divide-gray-200 dark:divide-gray-700">
              {isLoading ? (
                <tr>
                  <td colSpan={canModify ? 5 : 4} className="p-12 text-center text-gray-500 dark:text-gray-400">
                    <i className="fas fa-spinner fa-spin text-2xl mb-3 block text-blue-600 dark:text-blue-400"></i> 
                    กำลังโหลดข้อมูล...
                  </td>
                </tr>
              ) : products.length === 0 ? (
                <tr>
                  <td colSpan={canModify ? 5 : 4} className="p-12 text-center text-gray-500 dark:text-gray-400 font-medium">
                    กรุณาเลือกสาขา และกดค้นหาเพื่อแสดงข้อมูล
                  </td>
                </tr>
              ) : (
                products.map((item) => {
                  const isEdited = editedPrices[item.id] !== undefined;
                  return (
                    <tr 
                      key={item.id} 
                      className={`transition-colors duration-150 ${
                        isEdited 
                          ? 'bg-blue-50/80 hover:bg-blue-100/60 dark:bg-blue-900/20 dark:hover:bg-blue-900/30' 
                          : 'bg-white hover:bg-gray-100/80 dark:bg-gray-800 dark:hover:bg-gray-700/60'
                      }`}
                    >
                      {/* บาร์โค้ด / รหัสไม้ */}
                      <td className="p-3 font-mono font-medium text-gray-900 dark:text-gray-100 whitespace-nowrap">
                        {item.wood_code || '-'}
                      </td>

                      {/* ขนาด */}
                      <td className="p-3 font-semibold text-gray-900 dark:text-gray-100 whitespace-nowrap">
                        {item.thick} x {item.width} x {item.length}
                      </td>

                      {/* มิล */}
                      <td className="p-3 text-center font-medium text-gray-800 dark:text-gray-200">
                        {item.mil}
                      </td>

                      {/* ราคาเดิม */}
                      <td className="p-3 text-right font-bold text-gray-900 dark:text-gray-100">
                        {Number(item.unit_price).toFixed(2)}
                      </td>

                      {/* ราคาใหม่ */}
                      {canModify && (
                        <td className="p-3">
                          <div className="relative">
                            <span className={`absolute inset-y-0 left-0 flex items-center pl-3 text-sm font-bold ${
                              isEdited ? 'text-blue-600 dark:text-blue-400' : 'text-gray-500 dark:text-gray-400'
                            }`}>
                              ฿
                            </span>
                            <input
                              type="number"
                              step="0.01"
                              value={editedPrices[item.id] !== undefined ? editedPrices[item.id] : ''}
                              placeholder={Number(item.unit_price).toFixed(2)}
                              onChange={(e) => handlePriceChange(item.id, e.target.value)}
                              className={`w-full pl-8 pr-3 py-1.5 text-sm font-semibold rounded-md outline-none border transition-all duration-200 ${
                                isEdited 
                                  ? 'bg-white dark:bg-gray-900 border-blue-500 text-blue-900 dark:text-blue-300 focus:ring-2 focus:ring-blue-500/20 shadow-sm' 
                                  : 'bg-gray-50/80 dark:bg-gray-900 border-gray-300 dark:border-gray-600 text-gray-900 dark:text-gray-100 placeholder-gray-400 dark:placeholder-gray-500 focus:bg-white dark:focus:bg-gray-900 focus:border-blue-500 focus:ring-2 focus:ring-blue-500/20 hover:border-gray-400 dark:hover:border-gray-500'
                              }`}
                            />
                          </div>
                        </td>
                      )}
                    </tr>
                  );
                })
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
