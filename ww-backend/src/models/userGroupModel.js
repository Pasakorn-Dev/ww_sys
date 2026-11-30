const db = require('../config/db');

const UserGroupModel = {
    getAllGroups: async () => {
        const query = 'SELECT id, group_name FROM public.user_groups ORDER BY id ASC';
        const result = await db.query(query);
        return result.rows;
    },

    getGroupById: async (id) => {
        const query = 'SELECT id, group_name FROM public.user_groups WHERE id = $1';
        const result = await db.query(query, [id]);
        return result.rows[0];
    },

    findByName: async (groupName, excludeId = null) => {
        const query = excludeId
            ? 'SELECT id, group_name FROM public.user_groups WHERE LOWER(TRIM(group_name)) = LOWER($1) AND id <> $2 LIMIT 1'
            : 'SELECT id, group_name FROM public.user_groups WHERE LOWER(TRIM(group_name)) = LOWER($1) LIMIT 1';
        const params = excludeId ? [groupName, excludeId] : [groupName];
        const result = await db.query(query, params);
        return result.rows[0];
    },

    createGroup: async (groupName) => {
        const query = `
            INSERT INTO public.user_groups (group_name)
            VALUES ($1)
            RETURNING id, group_name;
        `;
        const result = await db.query(query, [groupName]);
        return result.rows[0];
    },

    updateGroup: async (id, groupName) => {
        const query = `
            UPDATE public.user_groups
            SET group_name = $1
            WHERE id = $2
            RETURNING id, group_name;
        `;
        const result = await db.query(query, [groupName, id]);
        return result.rows[0];
    },

    deleteGroup: async (id) => {
        const query = 'DELETE FROM public.user_groups WHERE id = $1 RETURNING id, group_name;';
        const result = await db.query(query, [id]);
        return result.rows[0];
    },

    getGroupPermissions: async (groupId) => {
        const query = `
            SELECT
                m.id AS menu_id,
                m.menu_name,
                m.link,
                m.icon,
                m.sort_order,
                m.parent_id,
                COALESCE(gp.can_view, false) AS can_view,
                COALESCE(gp.can_rpt, false) AS can_rpt,
                COALESCE(gp.can_add, false) AS can_add,
                COALESCE(gp.can_edit, false) AS can_edit,
                COALESCE(gp.can_delete, false) AS can_delete,
                COALESCE(gp.access_level, 3) AS access_level
            FROM public.menus m
            LEFT JOIN public.group_permissions gp
                ON gp.menu_id = m.id AND gp.group_id = $1
            ORDER BY m.parent_id ASC, m.sort_order ASC, m.id ASC;
        `;
        const result = await db.query(query, [groupId]);
        return result.rows;
    },

    saveGroupPermissions: async (groupId, permissions) => {
        const client = await db.connect();
        try {
            await client.query('BEGIN');

            const upsertQuery = `
                INSERT INTO public.group_permissions (
                    group_id, menu_id, can_view, can_rpt, can_add, can_edit, can_delete, access_level
                )
                VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
                ON CONFLICT (group_id, menu_id)
                DO UPDATE SET
                    can_view = EXCLUDED.can_view,
                    can_rpt = EXCLUDED.can_rpt,
                    can_add = EXCLUDED.can_add,
                    can_edit = EXCLUDED.can_edit,
                    can_delete = EXCLUDED.can_delete,
                    access_level = EXCLUDED.access_level;
            `;

            for (const item of permissions) {
                await client.query(upsertQuery, [
                    groupId,
                    item.menu_id,
                    item.can_view,
                    item.can_rpt,
                    item.can_add,
                    item.can_edit,
                    item.can_delete,
                    item.access_level
                ]);
            }

            await client.query('COMMIT');
        } catch (error) {
            await client.query('ROLLBACK');
            throw error;
        } finally {
            client.release();
        }
    }
};

module.exports = UserGroupModel;
