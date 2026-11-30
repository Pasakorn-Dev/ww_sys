const UserGroupModel = require('../models/userGroupModel');
const { ADMIN_GROUP_ID } = require('../middlewares/roleMiddleware');
const { saveAuditLog } = require('../utils/auditLogger');

const parseId = (rawId) => {
    const id = Number(rawId);
    return Number.isInteger(id) && id > 0 ? id : null;
};

const validateGroupName = (rawName) => {
    if (typeof rawName !== 'string') {
        return { error: 'กรุณาระบุชื่อกลุ่มผู้ใช้' };
    }
    const trimmed = rawName.trim();
    if (!trimmed) {
        return { error: 'กรุณาระบุชื่อกลุ่มผู้ใช้' };
    }
    if (trimmed.length > 50) {
        return { error: 'ชื่อกลุ่มผู้ใช้ต้องไม่เกิน 50 ตัวอักษร' };
    }
    return { value: trimmed };
};

const userGroupController = {
    getGroups: async (req, res) => {
        try {
            const groups = await UserGroupModel.getAllGroups();
            res.json({ success: true, data: groups });
        } catch (error) {
            console.error('Get user groups error:', error);
            res.status(500).json({ success: false, message: 'ไม่สามารถดึงข้อมูลกลุ่มผู้ใช้ได้' });
        }
    },

    createGroup: async (req, res) => {
        try {
            const { value: groupName, error } = validateGroupName(req.body?.group_name);
            if (error) {
                return res.status(400).json({ success: false, message: error });
            }

            const existing = await UserGroupModel.findByName(groupName);
            if (existing) {
                return res.status(409).json({ success: false, message: 'มีชื่อกลุ่มผู้ใช้นี้อยู่ในระบบแล้ว' });
            }

            const newGroup = await UserGroupModel.createGroup(groupName);

            await saveAuditLog({
                req,
                module: 'USER_GROUP',
                action: 'CREATE',
                status: 'SUCCESS',
                payload: { created: newGroup }
            });

            res.status(201).json({ success: true, message: 'เพิ่มกลุ่มผู้ใช้สำเร็จ', data: newGroup });
        } catch (error) {
            console.error('Create user group error:', error);
            if (error.code === '23505') {
                return res.status(409).json({ success: false, message: 'มีชื่อกลุ่มผู้ใช้นี้อยู่ในระบบแล้ว' });
            }
            res.status(500).json({ success: false, message: 'ไม่สามารถเพิ่มกลุ่มผู้ใช้ได้' });
        }
    },

    updateGroup: async (req, res) => {
        try {
            const id = parseId(req.params.id);
            if (!id) {
                return res.status(400).json({ success: false, message: 'รหัสกลุ่มผู้ใช้ไม่ถูกต้อง' });
            }

            const { value: groupName, error } = validateGroupName(req.body?.group_name);
            if (error) {
                return res.status(400).json({ success: false, message: error });
            }

            const before = await UserGroupModel.getGroupById(id);
            if (!before) {
                return res.status(404).json({ success: false, message: 'ไม่พบกลุ่มผู้ใช้นี้' });
            }

            const duplicate = await UserGroupModel.findByName(groupName, id);
            if (duplicate) {
                return res.status(409).json({ success: false, message: 'มีชื่อกลุ่มผู้ใช้นี้อยู่ในระบบแล้ว' });
            }

            const updatedGroup = await UserGroupModel.updateGroup(id, groupName);

            await saveAuditLog({
                req,
                module: 'USER_GROUP',
                action: 'UPDATE',
                status: 'SUCCESS',
                payload: { before, after: updatedGroup }
            });

            res.json({ success: true, message: 'แก้ไขกลุ่มผู้ใช้สำเร็จ', data: updatedGroup });
        } catch (error) {
            console.error('Update user group error:', error);
            if (error.code === '23505') {
                return res.status(409).json({ success: false, message: 'มีชื่อกลุ่มผู้ใช้นี้อยู่ในระบบแล้ว' });
            }
            res.status(500).json({ success: false, message: 'ไม่สามารถแก้ไขกลุ่มผู้ใช้ได้' });
        }
    },

    deleteGroup: async (req, res) => {
        try {
            const id = parseId(req.params.id);
            if (!id) {
                return res.status(400).json({ success: false, message: 'รหัสกลุ่มผู้ใช้ไม่ถูกต้อง' });
            }

            if (id === ADMIN_GROUP_ID) {
                return res.status(400).json({ success: false, message: 'ไม่สามารถลบกลุ่มผู้ดูแลระบบหลักได้' });
            }

            const deleted = await UserGroupModel.deleteGroup(id);
            if (!deleted) {
                return res.status(404).json({ success: false, message: 'ไม่พบกลุ่มผู้ใช้นี้' });
            }

            await saveAuditLog({
                req,
                module: 'USER_GROUP',
                action: 'DELETE',
                status: 'SUCCESS',
                payload: { deleted }
            });

            res.json({ success: true, message: 'ลบกลุ่มผู้ใช้สำเร็จ' });
        } catch (error) {
            console.error('Delete user group error:', error);
            if (error.code === '23503') {
                return res.status(400).json({ success: false, message: 'ไม่สามารถลบได้ เนื่องจากมีผู้ใช้งานหรือสิทธิ์ผูกอยู่กับกลุ่มนี้อยู่' });
            }
            res.status(500).json({ success: false, message: 'ไม่สามารถลบกลุ่มผู้ใช้ได้' });
        }
    },

    getGroupPermissions: async (req, res) => {
        try {
            const id = parseId(req.params.id);
            if (!id) {
                return res.status(400).json({ success: false, message: 'รหัสกลุ่มผู้ใช้ไม่ถูกต้อง' });
            }

            const group = await UserGroupModel.getGroupById(id);
            if (!group) {
                return res.status(404).json({ success: false, message: 'ไม่พบกลุ่มผู้ใช้นี้' });
            }

            const permissions = await UserGroupModel.getGroupPermissions(id);
            res.json({
                success: true,
                data: {
                    group,
                    permissions
                }
            });
        } catch (error) {
            console.error('Get group permissions error:', error);
            res.status(500).json({ success: false, message: 'ไม่สามารถดึงข้อมูลสิทธิ์กลุ่มผู้ใช้ได้' });
        }
    },

    updateGroupPermissions: async (req, res) => {
        try {
            const id = parseId(req.params.id);
            if (!id) {
                return res.status(400).json({ success: false, message: 'รหัสกลุ่มผู้ใช้ไม่ถูกต้อง' });
            }

            const group = await UserGroupModel.getGroupById(id);
            if (!group) {
                return res.status(404).json({ success: false, message: 'ไม่พบกลุ่มผู้ใช้นี้' });
            }

            const rawPermissions = req.body?.permissions;
            if (!Array.isArray(rawPermissions)) {
                return res.status(400).json({ success: false, message: 'รูปแบบข้อมูลสิทธิ์ไม่ถูกต้อง' });
            }

            const normalized = [];
            for (const item of rawPermissions) {
                const menuId = parseId(item?.menu_id);
                if (!menuId) {
                    return res.status(400).json({ success: false, message: 'พบ menu_id ไม่ถูกต้อง' });
                }

                const accessLevel = item?.access_level === undefined ? 3 : Number(item.access_level);
                if (![1, 2, 3].includes(accessLevel)) {
                    return res.status(400).json({ success: false, message: 'ระดับสิทธิ์ (access_level) ต้องเป็น 1, 2 หรือ 3 เท่านั้น' });
                }

                normalized.push({
                    menu_id: menuId,
                    can_view: Boolean(item?.can_view),
                    can_rpt: Boolean(item?.can_rpt),
                    can_add: Boolean(item?.can_add),
                    can_edit: Boolean(item?.can_edit),
                    can_delete: Boolean(item?.can_delete),
                    access_level: accessLevel
                });
            }

            await UserGroupModel.saveGroupPermissions(id, normalized);

            await saveAuditLog({
                req,
                module: 'USER_GROUP_PERMISSION',
                action: 'UPDATE',
                status: 'SUCCESS',
                payload: {
                    group_id: id,
                    group_name: group.group_name,
                    updated_count: normalized.length
                }
            });

            res.json({ success: true, message: 'บันทึกสิทธิ์กลุ่มผู้ใช้สำเร็จ' });
        } catch (error) {
            console.error('Update group permissions error:', error);
            if (error.code === '23503') {
                return res.status(400).json({ success: false, message: 'พบเมนูที่ไม่มีอยู่ในระบบ' });
            }
            res.status(500).json({ success: false, message: 'ไม่สามารถบันทึกสิทธิ์กลุ่มผู้ใช้ได้' });
        }
    }
};

module.exports = userGroupController;
