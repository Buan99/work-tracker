function pad2(n) {
  return String(n).padStart(2, "0");
}

export function formatYMD(d) {
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

export function getTodayYMD() {
  return formatYMD(new Date());
}

export function getMonthStartYMD() {
  const now = new Date();
  return formatYMD(new Date(now.getFullYear(), now.getMonth(), 1));
}

// ---------- 多维度时间段计算（按周 / 按月 / 按年 / 自定义） ----------

function parseLocalYMD(ymd, isEnd = false) {
  const m = String(ymd || "").match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return null;
  const y = Number(m[1]);
  const mo = Number(m[2]) - 1;
  const d = Number(m[3]);
  return isEnd ? new Date(y, mo, d, 23, 59, 59, 999) : new Date(y, mo, d, 0, 0, 0, 0);
}

export function getPeriodRange(type = "week", offset = 0, customStart = "", customEnd = "", refDate = null) {
  const now = refDate ? new Date(refDate) : new Date();
  const fmtMD = (d) => `${pad2(d.getMonth() + 1)}/${pad2(d.getDate())}`;

  if (type === "month") {
    const start = new Date(now.getFullYear(), now.getMonth() + offset, 1, 0, 0, 0, 0);
    const end = new Date(start.getFullYear(), start.getMonth() + 1, 0, 23, 59, 59, 999);
    const code = `${start.getFullYear()}-${pad2(start.getMonth() + 1)}`;
    return {
      type: "month",
      start,
      end,
      reportTitle: "月报",
      fileSlug: code,
      label: `${code} (${fmtMD(start)} - ${fmtMD(end)})`,
    };
  }

  if (type === "year") {
    const year = now.getFullYear() + offset;
    const start = new Date(year, 0, 1, 0, 0, 0, 0);
    const end = new Date(year, 11, 31, 23, 59, 59, 999);
    return {
      type: "year",
      start,
      end,
      reportTitle: "年度总结",
      fileSlug: String(year),
      label: `${year}年 (${fmtMD(start)} - ${fmtMD(end)})`,
    };
  }

  if (type === "custom") {
    let s = parseLocalYMD(customStart, false);
    let e = parseLocalYMD(customEnd, true);
    if (!s && !e) {
      s = new Date(now.getFullYear(), now.getMonth(), 1, 0, 0, 0, 0);
      e = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 23, 59, 59, 999);
    } else if (s && !e) {
      e = new Date(s.getFullYear(), s.getMonth(), s.getDate(), 23, 59, 59, 999);
    } else if (!s && e) {
      s = new Date(e.getFullYear(), e.getMonth(), e.getDate(), 0, 0, 0, 0);
    }
    if (s > e) {
      const tmpS = new Date(e.getFullYear(), e.getMonth(), e.getDate(), 0, 0, 0, 0);
      const tmpE = new Date(s.getFullYear(), s.getMonth(), s.getDate(), 23, 59, 59, 999);
      s = tmpS;
      e = tmpE;
    }
    const sStr = formatYMD(s);
    const eStr = formatYMD(e);
    return {
      type: "custom",
      start: s,
      end: e,
      reportTitle: "工作汇总",
      fileSlug: `${sStr}_to_${eStr}`,
      label: `${sStr} 至 ${eStr}`,
    };
  }

  // 默认：ISO 自然周（周一 00:00 至周日 23:59）
  const base = new Date(now.getFullYear(), now.getMonth(), now.getDate() + offset * 7);
  const day = (base.getDay() + 6) % 7; // Mon=0 .. Sun=6
  const start = new Date(base.getFullYear(), base.getMonth(), base.getDate() - day, 0, 0, 0, 0);
  const end = new Date(start.getFullYear(), start.getMonth(), start.getDate() + 6, 23, 59, 59, 999);

  const thursday = new Date(start.getFullYear(), start.getMonth(), start.getDate() + 3);
  const isoYear = thursday.getFullYear();
  const jan4 = new Date(isoYear, 0, 4);
  const jan4Day = (jan4.getDay() + 6) % 7;
  const week1Monday = new Date(isoYear, 0, 4 - jan4Day);
  const weekNum = Math.round((start - week1Monday) / (7 * 86400000)) + 1;
  const weekCode = `${isoYear}-W${pad2(weekNum)}`;

  return {
    type: "week",
    start,
    end,
    reportTitle: "周报",
    fileSlug: weekCode,
    label: `${weekCode} (${fmtMD(start)} - ${fmtMD(end)})`,
  };
}

export function isTimestampInRange(isoStr, start, end) {
  if (!isoStr) return false;
  const d = new Date(isoStr);
  if (Number.isNaN(d.getTime())) return false;
  return d >= start && d <= end;
}

export function formatShortDate(isoStr) {
  if (!isoStr) return "";
  const d = new Date(isoStr);
  if (Number.isNaN(d.getTime())) return isoStr;
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

export function toDatetimeLocalValue(isoStr) {
  if (!isoStr) return "";
  const d = new Date(isoStr);
  if (Number.isNaN(d.getTime())) return "";
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}T${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

export function fromDatetimeLocalValue(val) {
  if (!val) return null;
  const d = new Date(val);
  if (Number.isNaN(d.getTime())) return null;
  const tzMin = -d.getTimezoneOffset();
  const sign = tzMin >= 0 ? "+" : "-";
  const absMin = Math.abs(tzMin);
  const tzH = pad2(Math.floor(absMin / 60));
  const tzM = pad2(absMin % 60);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}T${pad2(d.getHours())}:${pad2(d.getMinutes())}:00${sign}${tzH}:${tzM}`;
}
