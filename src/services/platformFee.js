async function getCommissionPerCompleted(db) {
  const [[setting]] = await db.query('SELECT commission_per_completed FROM platform_settings WHERE id = 1');
  if (!setting) throw new Error('Platform commission setting is missing');
  return Number(setting.commission_per_completed);
}

module.exports = { getCommissionPerCompleted };
