import { Router } from 'express';
import { setRole, createNote, deleteProject } from '../controllers/admin.js';
import { allow } from '../middleware/allow.js';

const router = Router();
router.post('/users/:id/role', setRole);
router.post('/notes', createNote);
router.delete('/projects/:id', allow('owner'), deleteProject);
export default router;
