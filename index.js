// index.js
const { app, pool, getBranches } = require('./server');

// Local development
if (require.main === module && process.env.NODE_ENV !== 'production') {
  const port = process.env.PORT || 3000;
  app.listen(port, () => console.log(`Server running on port ${port}`));
  Promise.all([getBranches(), ...Array.from({ length: 6 }, () => pool.query('SELECT 1'))]).catch(() => {});
}

// Export for Vercel
module.exports = app;

