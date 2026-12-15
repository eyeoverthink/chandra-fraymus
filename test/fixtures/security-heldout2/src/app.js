import express from 'express';
import filesRouter from './routes/files.js';
import accountsRouter from './routes/accounts.js';
import adminRouter from './routes/admin.js';
import contentRouter from './routes/content.js';

const app = express();
app.use(express.json());
app.use('/files', filesRouter);
app.use('/accounts', accountsRouter);
app.use('/admin', adminRouter);
app.use('/content', contentRouter);
export default app;
