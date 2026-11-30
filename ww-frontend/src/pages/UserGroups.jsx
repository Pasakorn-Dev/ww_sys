// src/pages/UserGroups.jsx
import { useCallback, useEffect, useMemo, useState } from 'react';
import Swal from 'sweetalert2';
import apiFetch from '../services/apiFetch';
import GroupPermissionsModal from '../components/GroupPermissionsModal';

const MENU_PATH = '/manage/user-groups';

const getSwalTheme = () => ({
  background: document.documentElement.classList.contains('dark') ? '#1f2937' : '#ffffff',
  color: document.documentElement.classList.contains('dark') ? '#f3f4f6' : '#111827',
});

export default function UserGroups() {
  const [groups, setGroups] = useState([]);
  const [permissions, setPermissions] = useState({
    can_add: false,
    can_edit: false,
    can_delete: false,
  });
  const [loading, setLoading] = useState(true);
  const [searchQuery, setSearchQuery] = useState('');

  // Modal state
  const [isModalOpen, setIsModalOpen] = useState(false);
  const [editId, setEditId] = useState(null);
  const [groupName, setGroupName] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [permissionGroup, setPermissionGroup] = useState(null);

  const handleClosePermissionModal = useCallback(() => {
    setPermissionGroup(null);
  }, []);

  const fetchGroups = async () => {
    try {
      const data = await apiFetch('/user-groups');
      if (data?.success && Array.isArray(data.data)) {
        setGroups(data.data);
      } else if (data && !data.success) {
        Swal.fire({
          icon: 'error',
          title: 'โหลดข้อมูลไม่สำเร็จ',
          text: data.message || 'ไม่สามารถดึงข้อมูลกลุ่มผู้ใช้ได้',
          ...getSwalTheme(),
        });
      }
    } catch (error) {
      console.error('Fetch user groups error:', error);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    let isMounted = true;

    (async () => {
      try {
        const currentPath = window.location.pathname || MENU_PATH;
        const menuData = await apiFetch('/menus');
        if (!isMounted) return;

        if (menuData?.success && Array.isArray(menuData.data)) {
          const currentMenu =
            menuData.data.find((m) => m.link === currentPath) ||
            menuData.data.find((m) => m.link === MENU_PATH);

          if (currentMenu) {
            setPermissions({
              can_add: Boolean(currentMenu.can_add),
              can_edit: Boolean(currentMenu.can_edit),
              can_delete: Boolean(currentMenu.can_delete),
            });
          }
        }

        await fetchGroups();
      } catch (err) {
        console.error('Init UserGroups error:', err);
        if (isMounted) setLoading(false);
      }
    })();

    return () => {
      isMounted = false;
    };
  }, []);

  const filteredGroups = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) return groups;
    return groups.filter(
      (g) =>
        g.group_name?.toLowerCase().includes(q) ||
        String(g.id).includes(q)
    );
  }, [groups, searchQuery]);

  const openModal = (group = null) => {
    if (group) {
      setEditId(group.id);
      setGroupName(group.group_name || '');
    } else {
      setEditId(null);
      setGroupName('');
    }
    setIsModalOpen(true);
  };

  const closeModal = () => {
    if (submitting) return;
    setIsModalOpen(false);
    setEditId(null);
    setGroupName('');
  };

  const handleSubmit = async (e) => {
    e.preventDefault();
    const trimmed = groupName.trim();

    if (!trimmed) {
      Swal.fire({
        icon: 'warning',
        title: 'ข้อมูลไม่ครบถ้วน',
        text: 'กรุณาระบุชื่อกลุ่มผู้ใช้',
        ...getSwalTheme(),
      });
      return;
    }

    if (trimmed.length > 50) {
      Swal.fire({
        icon: 'warning',
        title: 'ข้อมูลยาวเกินกำหนด',
        text: 'ชื่อกลุ่มผู้ใช้ต้องไม่เกิน 50 ตัวอักษร',
        ...getSwalTheme(),
      });
      return;
    }

    setSubmitting(true);
    const url = editId ? `/user-groups/${editId}` : '/user-groups';
    const method = editId ? 'PUT' : 'POST';

    try {
      const data = await apiFetch(url, {
        method,
        body: JSON.stringify({ group_name: trimmed }),
      });

      if (data?.success) {
        Swal.mixin({
          toast: true,
          position: 'top-end',
          showConfirmButton: false,
          timer: 3000,
          timerProgressBar: true,
          ...getSwalTheme(),
        }).fire({
          icon: 'success',
          title: editId ? 'แก้ไขกลุ่มผู้ใช้สำเร็จ' : 'เพิ่มกลุ่มผู้ใช้สำเร็จ',
        });

        setIsModalOpen(false);
        setEditId(null);
        setGroupName('');
        await fetchGroups();
      } else {
        Swal.fire({
          icon: 'warning',
          title: 'ข้อผิดพลาด',
          text: data?.message || 'ไม่สามารถบันทึกข้อมูลได้',
          ...getSwalTheme(),
        });
      }
    } catch (error) {
      console.error('Submit user group error:', error);
      Swal.fire({
        icon: 'error',
        title: 'ระบบขัดข้อง',
        text: 'เกิดข้อผิดพลาดในการเชื่อมต่อเซิร์ฟเวอร์',
        ...getSwalTheme(),
      });
    } finally {
      setSubmitting(false);
    }
  };

  const handleDelete = async (group) => {
    const result = await Swal.fire({
      title: 'ยืนยันการลบกลุ่มผู้ใช้?',
      text: `ต้องการลบกลุ่ม "${group.group_name}" ใช่หรือไม่?`,
      icon: 'warning',
      showCancelButton: true,
      confirmButtonColor: '#d33',
      cancelButtonColor: '#6b7280',
      confirmButtonText: 'ใช่, ลบเลย!',
      cancelButtonText: 'ยกเลิก',
      ...getSwalTheme(),
    });

    if (!result.isConfirmed) return;

    try {
      const data = await apiFetch(`/user-groups/${group.id}`, { method: 'DELETE' });
      if (data?.success) {
        Swal.fire({
          icon: 'success',
          title: 'ลบสำเร็จ!',
          text: 'ข้อมูลกลุ่มผู้ใช้ถูกลบเรียบร้อยแล้ว',
          ...getSwalTheme(),
        });
        setGroups((prev) => prev.filter((g) => g.id !== group.id));
      } else {
        Swal.fire({
          icon: 'error',
          title: 'ลบไม่สำเร็จ!',
          text: data?.message || 'เกิดข้อผิดพลาดในการลบข้อมูล',
          ...getSwalTheme(),
        });
      }
    } catch (error) {
      console.error('Delete user group error:', error);
      Swal.fire({
        icon: 'error',
        title: 'ข้อผิดพลาด!',
        text: 'เกิดข้อผิดพลาดในการลบข้อมูล',
        ...getSwalTheme(),
      });
    }
  };

  if (loading) {
    return (
      <div className="p-8 text-center text-gray-500 dark:text-gray-400">
        กำลังโหลดข้อมูล...
      </div>
    );
  }

  return (
    <div className="p-4 md:p-6 max-w-5xl mx-auto">
      {/* Header */}
      <div className="flex flex-col sm:flex-row sm:justify-between sm:items-center gap-4 mb-6">
        <div>
          <h2 className="text-2xl font-bold text-gray-800 dark:text-gray-100">
            จัดการกลุ่มผู้ใช้ (User Groups)
          </h2>
          <p className="text-sm text-gray-500 dark:text-gray-400 mt-1">
            เพิ่ม แก้ไข และลบข้อมูลกลุ่มผู้ใช้งานในระบบ
          </p>
        </div>

        {permissions.can_add && (
          <button
            type="button"
            onClick={() => openModal()}
            className="bg-blue-600 hover:bg-blue-700 text-white px-4 py-2 rounded-lg shadow transition-colors flex items-center justify-center gap-2"
          >
            <i className="fas fa-plus"></i> เพิ่มกลุ่มผู้ใช้
          </button>
        )}
      </div>

      {/* Search Bar */}
      <div className="mb-4">
        <div className="relative max-w-sm">
          <i className="fas fa-search absolute left-3 top-1/2 -translate-y-1/2 text-gray-400"></i>
          <input
            type="text"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            placeholder="ค้นหาชื่อกลุ่มผู้ใช้..."
            className="w-full pl-10 pr-4 py-2 border border-gray-300 dark:border-gray-600 rounded-lg bg-white dark:bg-gray-800 text-gray-800 dark:text-gray-100 outline-none focus:ring-2 focus:ring-blue-500"
          />
        </div>
      </div>

      {/* Table */}
      <div className="bg-white dark:bg-gray-800 rounded-lg shadow-sm border border-gray-200 dark:border-gray-700 overflow-x-auto">
        <table className="w-full text-left border-collapse min-w-max">
          <thead className="bg-gray-100 dark:bg-gray-900 text-gray-700 dark:text-gray-300 border-b dark:border-gray-700">
            <tr>
              <th className="p-4 w-24">รหัส</th>
              <th className="p-4">ชื่อกลุ่มผู้ใช้</th>
              <th className="p-4 text-right w-80">จัดการ</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-gray-200 dark:divide-gray-700">
            {filteredGroups.length === 0 ? (
              <tr>
                <td
                  colSpan={3}
                  className="p-6 text-center text-gray-500 dark:text-gray-400"
                >
                  {searchQuery ? 'ไม่พบกลุ่มผู้ใช้ที่ค้นหา' : 'ไม่มีข้อมูลกลุ่มผู้ใช้'}
                </td>
              </tr>
            ) : (
              filteredGroups.map((group) => (
                <tr
                  key={group.id}
                  className="hover:bg-gray-50 dark:hover:bg-gray-700/60 text-gray-800 dark:text-gray-200 transition-colors"
                >
                  <td className="p-4 font-medium text-gray-600 dark:text-gray-400">
                    {group.id}
                  </td>
                  <td className="p-4 font-medium">{group.group_name}</td>
                  <td className="p-4 text-right space-x-2">
                    <button
                      type="button"
                      onClick={() => setPermissionGroup(group)}
                      className="bg-indigo-600 hover:bg-indigo-700 text-white px-3 py-1.5 rounded-lg shadow-sm transition-colors inline-flex items-center gap-2 text-sm"
                    >
                      <i className="fas fa-shield-alt"></i>
                      {permissions.can_edit ? 'กำหนดสิทธิ์' : 'ดูสิทธิ์'}
                    </button>
                    {permissions.can_edit && (
                      <button
                        type="button"
                        onClick={() => openModal(group)}
                        className="bg-yellow-500 hover:bg-yellow-600 text-white px-3 py-1.5 rounded-lg shadow-sm transition-colors inline-flex items-center gap-2 text-sm"
                      >
                        <i className="fas fa-edit"></i> แก้ไข
                      </button>
                    )}
                    {permissions.can_delete && (
                      <button
                        type="button"
                        onClick={() => handleDelete(group)}
                        className="bg-red-500 hover:bg-red-600 text-white px-3 py-1.5 rounded-lg shadow-sm transition-colors inline-flex items-center gap-2 text-sm"
                      >
                        <i className="fas fa-trash-alt"></i> ลบ
                      </button>
                    )}
                  </td>
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>

      {/* Modal เพิ่ม/แก้ไข */}
      {isModalOpen && (
        <div className="fixed inset-0 z-[60] flex items-center justify-center p-4 bg-black/50 backdrop-blur-sm transition-opacity">
          <div className="bg-white dark:bg-gray-800 rounded-xl shadow-2xl w-full max-w-md overflow-hidden transform transition-all">
            <div className="flex justify-between items-center p-6 border-b dark:border-gray-700">
              <h3 className="text-xl font-bold text-gray-800 dark:text-white">
                {editId ? 'แก้ไขกลุ่มผู้ใช้' : 'เพิ่มกลุ่มผู้ใช้ใหม่'}
              </h3>
              <button
                type="button"
                onClick={closeModal}
                disabled={submitting}
                className="text-gray-400 hover:text-gray-600 dark:hover:text-gray-200"
              >
                <i className="fas fa-times text-xl"></i>
              </button>
            </div>

            <form onSubmit={handleSubmit} className="p-6 space-y-4">
              <div>
                <label className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1">
                  ชื่อกลุ่มผู้ใช้ * <span className="text-xs text-gray-400">(ไม่เกิน 50 ตัวอักษร)</span>
                </label>
                <input
                  type="text"
                  name="group_name"
                  required
                  maxLength={50}
                  autoFocus
                  value={groupName}
                  onChange={(e) => setGroupName(e.target.value)}
                  placeholder="เช่น ผู้ดูแลระบบ, พนักงานบัญชี"
                  className="w-full px-4 py-2 border dark:border-gray-600 rounded-lg dark:bg-gray-700 dark:text-white outline-none focus:ring-2 focus:ring-blue-500"
                />
                <div className="text-right text-xs text-gray-400 mt-1">
                  {groupName.length}/50
                </div>
              </div>

              <div className="flex justify-end gap-3 pt-4 border-t dark:border-gray-700">
                <button
                  type="button"
                  onClick={closeModal}
                  disabled={submitting}
                  className="px-4 py-2 text-gray-700 bg-gray-100 hover:bg-gray-200 dark:text-gray-300 dark:bg-gray-700 dark:hover:bg-gray-600 rounded-lg"
                >
                  ยกเลิก
                </button>
                <button
                  type="submit"
                  disabled={submitting}
                  className="px-4 py-2 text-white bg-blue-600 hover:bg-blue-700 disabled:opacity-60 rounded-lg shadow flex items-center gap-2"
                >
                  {submitting && <i className="fas fa-spinner fa-spin"></i>}
                  บันทึกข้อมูล
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Modal กำหนดสิทธิ์กลุ่มผู้ใช้ */}
      {permissionGroup && (
        <GroupPermissionsModal
          group={permissionGroup}
          canEdit={permissions.can_edit}
          onClose={handleClosePermissionModal}
        />
      )}
    </div>
  );
}
