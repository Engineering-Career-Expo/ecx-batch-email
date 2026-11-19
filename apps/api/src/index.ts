import express from 'express';
import * as dotenv from 'dotenv';
dotenv.config();

const app = express();
const PORT = process.env.PORT || 4000;

app.use(express.json());

app.get('/', (req, res) => {
  res.json({ status: 'ECX Batch Email API server is live!' });
});

app.listen(PORT, () => {
  console.log(`Server running at http://localhost:${PORT}`);
});