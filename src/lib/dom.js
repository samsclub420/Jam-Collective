export const $ = id => document.getElementById(id);
export const store = {
  get(k, d) { try { const v = localStorage.getItem('collective-jam.' + k); return v == null ? d : JSON.parse(v); } catch { return d; } },
  set(k, v) { try { localStorage.setItem('collective-jam.' + k, JSON.stringify(v)); } catch {} }
};
