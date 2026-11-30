const express = require('express');
const router = express.Router();
const userGroupController = require('../controllers/userGroupController');
const verifyToken = require('../middlewares/authMiddleware');
const checkPermission = require('../middlewares/permissionMiddleware');

const MENU_LINK = '/manage/user-groups';

router.get('/', verifyToken, checkPermission(MENU_LINK, 'view'), userGroupController.getGroups);
router.post('/', verifyToken, checkPermission(MENU_LINK, 'add'), userGroupController.createGroup);
router.put('/:id', verifyToken, checkPermission(MENU_LINK, 'edit'), userGroupController.updateGroup);
router.delete('/:id', verifyToken, checkPermission(MENU_LINK, 'delete'), userGroupController.deleteGroup);

router.get('/:id/permissions', verifyToken, checkPermission(MENU_LINK, 'view'), userGroupController.getGroupPermissions);
router.put('/:id/permissions', verifyToken, checkPermission(MENU_LINK, 'edit'), userGroupController.updateGroupPermissions);

module.exports = router;
