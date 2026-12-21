'use strict';
// Projects: chats grouped with shared instructions and files.
const db = require('../db');
const files = require('../files');
const projects = require('../projects');
const permissions = require('../permissions');
const { json, error, readJson } = require('../http');

const UUID = /^[0-9a-f-]{36}$/i;

async function own(req, id) {
  if (!UUID.test(id)) return null;
  const r = await db.query('SELECT * FROM projects WHERE id = $1 AND user_id = $2', [id, req.user.userId]);
  return r.rows[0] || null;
}

function cleanName(n) { const s = String(n || '').trim().slice(0, 80); if (!s) throw Object.assign(new Error('name required'), { status: 400 }); return s; }

// A project's permission mode (docs/plans/permission-modes.md): one of the modes, or null for the owner's default.
function cleanMode(m) {
  if (m === undefined || m === null || m === '') return null;
  if (!permissions.isMode(m)) throw Object.assign(new Error(`permission_mode is one of ${permissions.MODE_IDS.join(', ')} or null`), { status: 400, type: 'invalid_request' });
  return m;
}

function register(router) {
  router.add('GET', '/api/projects', async (req, res) => {
    const r = await db.query(
      `SELECT p.id, p.name, p.instructions, p.permission_mode, p.created_at, p.updated_at,
         (SELECT count(*)::int FROM conversations c WHERE c.project_id = p.id) AS chat_count,
         (SELECT count(*)::int FROM project_files f WHERE f.project_id = p.id) AS file_count
       FROM projects p WHERE p.user_id = $1 ORDER BY p.updated_at DESC`, [req.user.userId]);
    json(res, 200, { data: r.rows });
  });

  router.add('POST', '/api/projects', async (req, res) => {
    const b = await readJson(req);
    const r = await db.query('INSERT INTO projects (user_id, name, instructions, permission_mode) VALUES ($1, $2, $3, $4) RETURNING *',
      [req.user.userId, cleanName(b.name), String(b.instructions || '').slice(0, 20000), cleanMode(b.permission_mode)]);
    json(res, 201, { ...r.rows[0], files: [], conversations: [] });
  });

  router.add('GET', '/api/projects/:id', async (req, res, { id }) => {
    const p = await own(req, id);
    if (!p) return error(res, 404, 'project not found', 'not_found');
    const convs = await db.query('SELECT id, title, model, source, mode, created_at, updated_at FROM conversations WHERE project_id = $1 ORDER BY updated_at DESC LIMIT 200', [p.id]);
    json(res, 200, { ...p, files: await projects.filesOf(p.id), conversations: convs.rows });
  });

  router.add('PATCH', '/api/projects/:id', async (req, res, { id }) => {
    const p = await own(req, id);
    if (!p) return error(res, 404, 'project not found', 'not_found');
    const b = await readJson(req);
    const r = await db.query('UPDATE projects SET name = $2, instructions = $3, permission_mode = $4, updated_at = now() WHERE id = $1 RETURNING *',
      [p.id, 'name' in b ? cleanName(b.name) : p.name, 'instructions' in b ? String(b.instructions || '').slice(0, 20000) : p.instructions,
        'permission_mode' in b ? cleanMode(b.permission_mode) : p.permission_mode]);
    json(res, 200, r.rows[0]);
  });

  router.add('DELETE', '/api/projects/:id', async (req, res, { id }) => {
    const p = await own(req, id);
    if (!p) return error(res, 404, 'project not found', 'not_found');
    await db.query('DELETE FROM projects WHERE id = $1', [p.id]); // chats stay, they just leave the project
    json(res, 200, { deleted: true, id: p.id });
  });

  router.add('POST', '/api/projects/:id/files', async (req, res, { id }) => {
    const p = await own(req, id);
    if (!p) return error(res, 404, 'project not found', 'not_found');
    const b = await readJson(req);
    const f = await files.meta(req.user.userId, String(b.file_id || ''));
    if (!f) return error(res, 404, 'file not found', 'not_found');
    await db.query('INSERT INTO project_files (project_id, file_id) VALUES ($1, $2) ON CONFLICT DO NOTHING', [p.id, f.id]);
    await db.query('UPDATE projects SET updated_at = now() WHERE id = $1', [p.id]);
    json(res, 201, { files: await projects.filesOf(p.id) });
  });

  router.add('DELETE', '/api/projects/:id/files/:fileId', async (req, res, { id, fileId }) => {
    const p = await own(req, id);
    if (!p) return error(res, 404, 'project not found', 'not_found');
    const r = await db.query('DELETE FROM project_files WHERE project_id = $1 AND file_id::text = $2', [p.id, fileId]);
    if (!r.rowCount) return error(res, 404, 'file not in this project', 'not_found');
    json(res, 200, { files: await projects.filesOf(p.id) });
  });
}

module.exports = { register };
