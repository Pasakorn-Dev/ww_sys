// src/components/GroupPermissionsModal.jsx
import { useEffect, useMemo, useState } from 'react';
import Swal from 'sweetalert2';
import apiFetch from '../services/apiFetch';

const PERM_FIELDS = [
  { key: 'can_view', label: 'เข้าถึง' },
  { key: 'can_rpt', label: 'รายงาน' },
  { key: 'can_add', label: 'เพิ่ม' },
  { key: 'can_edit', label: 'แก้ไข' },
  { key: 'can_delete', label: 'ลบ' },
];

const ACCESS_LEVELS = [
  { value: 1, label: 'Level 1 (ทุกสาขา)' },
  { value: 2, label: 'Level 2 (สาขาหลัก + ที่กำหนด)' },
  { value: 3, label: 'Level 3 (เฉพาะสาขาหลัก)' },
];

const getSwalTheme = () => ({
  background: document.documentElement.classList.contains('dark') ? '#1f2937' : '#ffffff',
  color: document.documentElement.classList.contains('dark') ? '#f3f4f6' : '#111827',
});

const sortMenusHierarchically = (items) => {
  const byOrder = (a, b) => (a.sort_order - b.sort_order) || (a.menu_id - b.menu_id);
  const parents = items.filter((m) => !m.parent_id || m.parent_id === 0).sort(byOrder);
  const parentIds = new Set(parents.map((p) => p.menu_id));

  const childrenByParent = new Map();
  const orphans = [];

  for (const item of items) {
    if (!item.parent_id || item.parent_id === 0) continue;
    if (parentIds.has(item.parent_id)) {
      if (!childrenByParent.has(item.parent_id)) {
        childrenByParent.set(item.parent_id, []);
      }
      childrenByParent.get(item.parent_id).push(item);
    } else {
      orphans.push(item);
    }
  }

  const ordered = [];
  for (const parent of parents) {
    const children = (childrenByParent.get(parent.menu_id) || []).sort(byOrder);
    ordered.push({ ...parent, isParent: true, hasChildren: children.length > 0 });
    for (const child of children) {
      ordered.push({ ...child, isParent: false, hasChildren: false });
    }
  }

  for (const orphan of orphans.sort(byOrder)) {
    ordered.push({ ...orphan, isParent: false, hasChildren: false });
  }

  return ordered;
};

export default function GroupPermissionsModal({ group, canEdit, onClose }) {
  const [rows, setRows] = useState([]);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [bulkLevel, setBulkLevel] = useState('');

  useEffect(() => {
    if (!group?.id) return;
    let isMounted = true;

    (async () => {
      setLoading(true);
      try {
        const res = await apiFetch(`/user-groups/${group.id}/permissions`);
        if (!isMounted) return;

        if (res?.success && Array.isArray(res.data?.permissions)) {
          setRows(sortMenusHierarchically(res.data.permissions));
        } else {
          Swal.fire({
            icon: 'error',
            title: 'โหลดสิทธิ์ไม่สำเร็จ',
            text: res?.message || 'ไม่สามารถดึงข้อมูลสิทธิ์เมนูได้',
            ...getSwalTheme(),
          });
          onClose();
        }
      } catch (error) {
        console.error('Fetch group permissions error:', error);
        if (isMounted) {
          Swal.fire({
            icon: 'error',
            title: 'ระบบขัดข้อง',
            text: 'เกิดข้อผิดพลาดในการโหลดข้อมูลสิทธิ์',
            ...getSwalTheme(),
          });
          onClose();
        }
      } finally {
        if (isMounted) setLoading(false);
      }
    })();

    return () => {
      isMounted = false;
    };
  }, [group?.id, onClose]);

  const visibleRows = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) return rows;

    const matchedIds = new Set();
    const parentIdsToInclude = new Set();

    for (const r of rows) {
      const hit =
        r.menu_name?.toLowerCase().includes(q) ||
        r.link?.toLowerCase().includes(q);
      if (hit) {
        matchedIds.add(r.menu_id);
        if (r.parent_id && r.parent_id !== 0) {
          parentIdsToInclude.add(r.parent_id);
        }
      }
    }

    return rows.filter(
      (r) => matchedIds.has(r.menu_id) || parentIdsToInclude.has(r.menu_id)
    );
  }, [rows, searchQuery]);

  const visibleIds = useMemo(
    () => new Set(visibleRows.map((r) => r.menu_id)),
    [visibleRows]
  );

  const viewCount = useMemo(
    () => rows.filter((r) => r.can_view).length,
    [rows]
  );

  const updateRowPermission = (menuId, field, value) => {
    if (!canEdit) return;
    setRows((prev) =>
      prev.map((row) => {
        if (row.menu_id !== menuId) return row;

        if (field === 'access_level') {
          return { ...row, access_level: Number(value) };
        }

        if (field === 'can_view') {
          return value
            ? { ...row, can_view: true }
            : {
                ...row,
                can_view: false,
                can_rpt: false,
                can_add: false,
                can_edit: false,
                can_delete: false,
              };
        }

        return {
          ...row,
          [field]: value,
          can_view: value ? true : row.can_view,
        };
      })
    );
  };

  const toggleRowAll = (menuId, enable) => {
    if (!canEdit) return;
    setRows((prev) =>
      prev.map((row) =>
        row.menu_id === menuId
          ? {
              ...row,
              can_view: enable,
              can_rpt: enable,
              can_add: enable,
              can_edit: enable,
              can_delete: enable,
            }
          : row
      )
    );
  };

  const toggleColumnAll = (field, enable) => {
    if (!canEdit) return;
    setRows((prev) =>
      prev.map((row) => {
        if (!visibleIds.has(row.menu_id)) return row;
        if (field === 'can_view') {
          return enable
            ? { ...row, can_view: true }
            : {
                ...row,
                can_view: false,
                can_rpt: false,
                can_add: false,
                can_edit: false,
                can_delete: false,
              };
        }
        return {
          ...row,
          [field]: enable,
          can_view: enable ? true : row.can_view,
        };
      })
    );
  };

  const setAllPermissions = (enable) => {
    if (!canEdit) return;
    setRows((prev) =>
      prev.map((row) =>
        visibleIds.has(row.menu_id)
          ? {
              ...row,
              can_view: enable,
              can_rpt: enable,
              can_add: enable,
              can_edit: enable,
              can_delete: enable,
            }
          : row
      )
    );
  };

  const applyBulkLevel = (levelValue) => {
    setBulkLevel(levelValue);
    if (!canEdit || !levelValue) return;
    const lvl = Number(levelValue);
    setRows((prev) =>
      prev.map((row) =>
        visibleIds.has(row.menu_id) ? { ...row, access_level: lvl } : row
      )
    );
  };

  const isColumnAllChecked = (field) =>
    visibleRows.length > 0 && visibleRows.every((r) => Boolean(r[field]));

  const handleSave = async () => {
    if (!canEdit) return;
    setSaving(true);
    try {
      const payload = rows.map((r) => ({
        menu_id: r.menu_id,
        can_view: Boolean(r.can_view),
        can_rpt: Boolean(r.can_rpt),
        can_add: Boolean(r.can_add),
        can_edit: Boolean(r.can_edit),
        can_delete: Boolean(r.can_delete),
        access_level: Number(r.access_level || 3),
      }));

      const res = await apiFetch(`/user-groups/${group.id}/permissions`, {
        method: 'PUT',
        body: JSON.stringify({ permissions: payload }),
      });

      if (res?.success) {
        Swal.mixin({
          toast: true,
          position: 'top-end',
          showConfirmButton: false,
          timer: 3000,
          timerProgressBar: true,
          ...getSwalTheme(),
        }).fire({
          icon: 'success',
          title: 'บันทึกสิทธิ์กลุ่มผู้ใช้สำเร็จ',
        });
        onClose();
      } else {
        Swal.fire({
          icon: 'warning',
          title: 'บันทึกไม่สำเร็จ',
          text: res?.message || 'ไม่สามารถบันทึกสิทธิ์ได้',
          ...getSwalTheme(),
        });
      }
    } catch (error) {
      console.error('Save group permissions error:', error);
      Swal.fire({
        icon: 'error',
        title: 'ระบบขัดข้อง',
        text: 'เกิดข้อผิดพลาดในการเชื่อมต่อเซิร์ฟเวอร์',
        ...getSwalTheme(),
      });
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="fixed inset-0 z-[70] flex items-center justify-center p-2 sm:p-4 bg-black/50 backdrop-blur-sm">
      <div className="bg-white dark:bg-gray-800 rounded-xl shadow-2xl w-full max-w-6xl max-h-[90vh] flex flex-col overflow-hidden">
        {/* Header */}
        <div className="flex justify-between items-center px-6 py-4 border-b dark:border-gray-700">
          <div>
            <h3 className="text-xl font-bold text-gray-800 dark:text-white flex items-center gap-2">
              <i className="fas fa-shield-alt text-indigo-600 dark:text-indigo-400"></i>
              {canEdit ? 'กำหนดสิทธิ์การใช้งาน' : 'ดูสิทธิ์การใช้งาน'}:{' '}
              <span className="text-indigo-600 dark:text-indigo-400">
                {group?.group_name}
              </span>
            </h3>
            <p className="text-xs text-gray-500 dark:text-gray-400 mt-1">
              กำหนดสิทธิ์การเข้าถึงเมนู รายงาน เพิ่ม แก้ไข ลบ และระดับการเข้าถึงข้อมูลสาขา (Level)
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            disabled={saving}
            className="text-gray-400 hover:text-gray-600 dark:hover:text-gray-200 p-1"
          >
            <i className="fas fa-times text-xl"></i>
          </button>
        </div>

        {/* Toolbar */}
        <div className="px-6 py-3 bg-gray-50 dark:bg-gray-900/50 border-b dark:border-gray-700 flex flex-wrap items-center justify-between gap-3">
          <div className="relative w-full sm:w-64">
            <i className="fas fa-search absolute left-3 top-1/2 -translate-y-1/2 text-gray-400 text-sm"></i>
            <input
              type="text"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="ค้นหาเมนู หรือลิงก์..."
              className="w-full pl-9 pr-3 py-1.5 text-sm border border-gray-300 dark:border-gray-600 rounded-lg bg-white dark:bg-gray-800 text-gray-800 dark:text-gray-100 outline-none focus:ring-2 focus:ring-indigo-500"
            />
          </div>

          {canEdit && (
            <div className="flex flex-wrap items-center gap-2">
              <select
                value={bulkLevel}
                onChange={(e) => applyBulkLevel(e.target.value)}
                className="text-sm px-3 py-1.5 border border-gray-300 dark:border-gray-600 rounded-lg bg-white dark:bg-gray-800 text-gray-700 dark:text-gray-200 outline-none focus:ring-2 focus:ring-indigo-500"
              >
                <option value="">ตั้งค่า Level ทั้งหมด...</option>
                {ACCESS_LEVELS.map((lvl) => (
                  <option key={lvl.value} value={lvl.value}>
                    {lvl.label}
                  </option>
                ))}
              </select>

              <button
                type="button"
                onClick={() => setAllPermissions(true)}
                className="text-xs sm:text-sm px-3 py-1.5 bg-emerald-600 hover:bg-emerald-700 text-white rounded-lg transition-colors flex items-center gap-1.5"
              >
                <i className="fas fa-check-double"></i> เปิดทั้งหมด
              </button>

              <button
                type="button"
                onClick={() => setAllPermissions(false)}
                className="text-xs sm:text-sm px-3 py-1.5 bg-gray-500 hover:bg-gray-600 text-white rounded-lg transition-colors flex items-center gap-1.5"
              >
                <i className="fas fa-ban"></i> ล้างทั้งหมด
              </button>
            </div>
          )}
        </div>

        {/* Table Body */}
        <div className="flex-1 overflow-auto">
          {loading ? (
            <div className="p-12 text-center text-gray-500 dark:text-gray-400">
              <i className="fas fa-spinner fa-spin mr-2"></i> กำลังโหลดข้อมูลสิทธิ์เมนู...
            </div>
          ) : (
            <table className="w-full text-left border-collapse min-w-[780px]">
              <thead className="sticky top-0 z-10 bg-gray-100 dark:bg-gray-900 text-gray-700 dark:text-gray-300 border-b dark:border-gray-700 text-sm">
                <tr>
                  <th className="py-3 px-4">เมนู</th>
                  {PERM_FIELDS.map((f) => (
                    <th key={f.key} className="py-3 px-2 text-center w-20">
                      <label className="inline-flex flex-col items-center gap-1 cursor-pointer select-none">
                        <span>{f.label}</span>
                        {canEdit && (
                          <input
                            type="checkbox"
                            checked={isColumnAllChecked(f.key)}
                            onChange={(e) => toggleColumnAll(f.key, e.target.checked)}
                            className="w-4 h-4 text-indigo-600 rounded cursor-pointer"
                            title={`เลือก/ยกเลิก ${f.label} ทั้งหมด`}
                          />
                        )}
                      </label>
                    </th>
                  ))}
                  {canEdit && (
                    <th className="py-3 px-2 text-center w-20">ทั้งหมด</th>
                  )}
                  <th className="py-3 px-4 w-56">Level (สิทธิ์สาขา)</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-gray-200 dark:divide-gray-700 text-sm">
                {visibleRows.length === 0 ? (
                  <tr>
                    <td
                      colSpan={canEdit ? 8 : 7}
                      className="p-8 text-center text-gray-500 dark:text-gray-400"
                    >
                      ไม่พบเมนูที่ค้นหา
                    </td>
                  </tr>
                ) : (
                  visibleRows.map((row) => {
                    const allChecked = PERM_FIELDS.every((f) => Boolean(row[f.key]));
                    const isChild = !row.isParent && row.parent_id && row.parent_id !== 0;

                    return (
                      <tr
                        key={row.menu_id}
                        className={`transition-colors ${
                          row.isParent
                            ? 'bg-gray-50/70 dark:bg-gray-800/80 font-medium'
                            : 'hover:bg-gray-50 dark:hover:bg-gray-700/50'
                        }`}
                      >
                        <td className="py-2.5 px-4 text-gray-800 dark:text-gray-200">
                          <div className={`flex items-center gap-2.5 ${isChild ? 'pl-6' : ''}`}>
                            {isChild && (
                              <span className="text-gray-400 text-xs">↳</span>
                            )}
                            <i
                              className={`${row.icon || 'fas fa-circle'} w-4 text-center ${
                                row.isParent
                                  ? 'text-indigo-500 dark:text-indigo-400'
                                  : 'text-gray-400 dark:text-gray-500'
                              }`}
                            ></i>
                            <div>
                              <div className="leading-tight">{row.menu_name}</div>
                              <div className="text-xs text-gray-400 dark:text-gray-500 font-normal">
                                {row.link}
                              </div>
                            </div>
                          </div>
                        </td>

                        {PERM_FIELDS.map((f) => (
                          <td key={f.key} className="py-2.5 px-2 text-center">
                            <input
                              type="checkbox"
                              checked={Boolean(row[f.key])}
                              disabled={!canEdit}
                              onChange={(e) =>
                                updateRowPermission(row.menu_id, f.key, e.target.checked)
                              }
                              className="w-4 h-4 text-indigo-600 rounded cursor-pointer disabled:cursor-not-allowed"
                            />
                          </td>
                        ))}

                        {canEdit && (
                          <td className="py-2.5 px-2 text-center">
                            <input
                              type="checkbox"
                              checked={allChecked}
                              onChange={(e) => toggleRowAll(row.menu_id, e.target.checked)}
                              className="w-4 h-4 text-emerald-600 rounded cursor-pointer"
                              title="เลือกทั้งหมดในแถวนี้"
                            />
                          </td>
                        )}

                        <td className="py-2.5 px-4">
                          <select
                            value={row.access_level ?? 3}
                            disabled={!canEdit}
                            onChange={(e) =>
                              updateRowPermission(row.menu_id, 'access_level', e.target.value)
                            }
                            className="w-full px-2.5 py-1.5 text-xs border border-gray-300 dark:border-gray-600 rounded-lg bg-white dark:bg-gray-700 text-gray-800 dark:text-gray-100 outline-none focus:ring-2 focus:ring-indigo-500 disabled:opacity-60"
                          >
                            {ACCESS_LEVELS.map((lvl) => (
                              <option key={lvl.value} value={lvl.value}>
                                {lvl.label}
                              </option>
                            ))}
                          </select>
                        </td>
                      </tr>
                    );
                  })
                )}
              </tbody>
            </table>
          )}
        </div>

        {/* Footer */}
        <div className="px-6 py-4 border-t dark:border-gray-700 bg-gray-50 dark:bg-gray-900/50 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
          <div className="text-sm text-gray-600 dark:text-gray-300">
            เปิดสิทธิ์เข้าถึง <span className="font-semibold text-indigo-600 dark:text-indigo-400">{viewCount}</span> / {rows.length} เมนู
          </div>

          <div className="flex justify-end gap-3">
            <button
              type="button"
              onClick={onClose}
              disabled={saving}
              className="px-4 py-2 text-gray-700 bg-gray-200 hover:bg-gray-300 dark:text-gray-300 dark:bg-gray-700 dark:hover:bg-gray-600 rounded-lg transition-colors"
            >
              {canEdit ? 'ยกเลิก' : 'ปิด'}
            </button>
            {canEdit && (
              <button
                type="button"
                onClick={handleSave}
                disabled={saving || loading}
                className="px-5 py-2 text-white bg-indigo-600 hover:bg-indigo-700 disabled:opacity-60 rounded-lg shadow flex items-center gap-2 transition-colors"
              >
                {saving ? (
                  <>
                    <i className="fas fa-spinner fa-spin"></i> กำลังบันทึก...
                  </>
                ) : (
                  <>
                    <i className="fas fa-save"></i> บันทึกสิทธิ์
                  </>
                )}
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
