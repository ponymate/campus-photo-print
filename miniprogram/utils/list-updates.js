// 追加分页只跨逻辑/视图桥发送新增或更新行，避免重传已有整个列表。
module.exports = (previous, incoming, more) => {
  if (!more) return { rows: incoming, patch: { orders: incoming } };
  const rows = previous.slice(), positions = new Map(rows.map((r, i) => [r.id, i])), patch = {};
  for (const row of incoming) {
    let index = positions.get(row.id);
    if (index === undefined) { index = rows.length; positions.set(row.id, index); }
    rows[index] = row; patch[`orders[${index}]`] = row;
  }
  return { rows, patch };
};
