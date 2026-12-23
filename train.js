/*
 * 電車カウントダウンのルール部分（画面の描画はしない）。
 *
 * ブラウザでは file:// で直接開けるように ES Modules を使わず、
 * 通常の <script src="train.js"> で読み込んで window.TrainCountdown として使う。
 * Node（テスト）では require("./train.js") で同じ関数を使う。
 *
 * 現在時刻（ms。Date.now() と同じ数え方）と保存先（storage）は引数で受け取る。
 *
 * 時刻の考え方:
 *   - 日本時間は「世界標準時 + 9 時間」で計算する（日本に夏時間はない）。端末のタイムゾーンは使わない。
 *   - 「運行日」は SERVICE_DAY_START_HOUR 時に切り替わる。それより前の深夜は前の日の運行日の 24 時台以降。
 *   - 日付は「1970-01-01 からの日数」（日番号）、発車時刻は「運行日の 0:00 からの分」（例: 24:05 = 1445）で持つ。
 *   - 時刻表は貼り付けた文字のまま保存し、使うときに parseTimetable で読む（元データを 1 つにするため）。
 */
(function () {
  "use strict";

  var CONFIG = {
    // 運行日の切り替わり（日本時間の時）。0〜(この値-1) 時台は前の運行日の 24 時台以降として扱う
    SERVICE_DAY_START_HOUR: 4,
    // 祝日を計算できる年の範囲（現在の祝日法と、春分・秋分の近似式が使える範囲）
    HOLIDAY_FIRST_YEAR: 2022,
    HOLIDAY_LAST_YEAR: 2099,
    DATA_KEY: "trainCountdown.data",
    OVERRIDE_KEY: "trainCountdown.override",
    BROKEN_KEY_PREFIX: "trainCountdown.broken.",
    APP_ID: "trainCountdown",
    DATA_VERSION: 1,
    MAX_NAME: 40,
    MAX_LABEL: 30,
    MAX_ROUTES: 30,
    MAX_SEGMENTS: 20,
    MAX_RIDE: 300,
    MAX_TRANSFER: 180,
    MAX_TIMETABLE_CHARS: 50000,
    MAX_IMPORT_CHARS: 5000000,
    LOOKAHEAD_DAYS: 14,
  };

  var SECOND = 1000;
  var MINUTE = 60 * SECOND;
  var HOUR = 60 * MINUTE;
  var DAY = 24 * HOUR;
  var JST_OFFSET = 9 * HOUR;
  var WEEKDAY_NAMES = ["日", "月", "火", "水", "木", "金", "土"];
  var DAY_TYPES = ["weekday", "holiday"];
  var DAY_TYPE_LABEL = { weekday: "平日", holiday: "土休日" };

  function pad2(n) {
    return (n < 10 ? "0" : "") + n;
  }

  // ---- 日付と運行日 --------------------------------------------------------

  /** 年月日 → 日番号 */
  function dayNumber(year, month, day) {
    return Math.round(Date.UTC(year, month - 1, day) / DAY);
  }

  /** 日番号 → { year, month, day, weekday }（weekday は 0 = 日曜） */
  function dayParts(n) {
    var d = new Date(n * DAY);
    return {
      year: d.getUTCFullYear(),
      month: d.getUTCMonth() + 1,
      day: d.getUTCDate(),
      weekday: d.getUTCDay(),
    };
  }

  /** 日番号 → "2026-12-23" */
  function dayKey(n) {
    var p = dayParts(n);
    return p.year + "-" + pad2(p.month) + "-" + pad2(p.day);
  }

  /** その瞬間が属する運行日の日番号 */
  function serviceDayOf(ms) {
    return Math.floor((ms + JST_OFFSET - CONFIG.SERVICE_DAY_START_HOUR * HOUR) / DAY);
  }

  /** 運行日と「0:00 からの分」→ その瞬間（ms） */
  function departureMs(serviceDay, minutes) {
    return serviceDay * DAY - JST_OFFSET + minutes * MINUTE;
  }

  function floorSecond(ms) {
    return Math.floor(ms / SECOND) * SECOND;
  }

  /** 日本時間の "05:12"（withSeconds なら "05:12:30"） */
  function formatClock(ms, withSeconds) {
    var d = new Date(ms + JST_OFFSET);
    var text = pad2(d.getUTCHours()) + ":" + pad2(d.getUTCMinutes());
    return withSeconds ? text + ":" + pad2(d.getUTCSeconds()) : text;
  }

  /** 日番号 → "12月23日(水)" */
  function formatDay(n) {
    var p = dayParts(n);
    return p.month + "月" + p.day + "日(" + WEEKDAY_NAMES[p.weekday] + ")";
  }

  /** 時刻の表示。いまと運行日が違うときは、カレンダーの日付も付ける */
  function formatMoment(ms, nowMs) {
    if (serviceDayOf(ms) === serviceDayOf(nowMs)) return formatClock(ms);
    return formatDay(Math.floor((ms + JST_OFFSET) / DAY)) + " " + formatClock(ms);
  }

  /** 残り時間 → "3分20秒" / "1時間2分3秒" / "20秒" */
  function formatRemaining(ms) {
    var total = Math.max(0, Math.floor(ms / SECOND));
    var h = Math.floor(total / 3600);
    var m = Math.floor((total % 3600) / 60);
    var s = total % 60;
    return (h ? h + "時間" : "") + (h || m ? m + "分" : "") + s + "秒";
  }

  /** 運行日の 0:00 からの分 → "24:05" */
  function formatServiceTime(minutes) {
    return pad2(Math.floor(minutes / 60)) + ":" + pad2(minutes % 60);
  }

  // ---- 祝日 ----------------------------------------------------------------

  function isHolidaySupported(n) {
    var y = dayParts(n).year;
    return y >= CONFIG.HOLIDAY_FIRST_YEAR && y <= CONFIG.HOLIDAY_LAST_YEAR;
  }

  var holidayCache = {};

  /** その年の祝日・休日の表 { 日番号: 名前 } を作る */
  function holidaysOfYear(year) {
    if (holidayCache[year]) return holidayCache[year];
    var base = {};
    function fixed(month, day, name) {
      base[dayNumber(year, month, day)] = name;
    }
    function nthMonday(month, nth, name) {
      var first = dayNumber(year, month, 1);
      var toMonday = (8 - dayParts(first).weekday) % 7;
      base[first + toMonday + (nth - 1) * 7] = name;
    }
    // 春分・秋分の近似式（1980〜2099 年用）
    function equinox(origin) {
      return Math.floor(origin + 0.242194 * (year - 1980) - Math.floor((year - 1980) / 4));
    }
    fixed(1, 1, "元日");
    nthMonday(1, 2, "成人の日");
    fixed(2, 11, "建国記念の日");
    fixed(2, 23, "天皇誕生日");
    fixed(3, equinox(20.8431), "春分の日");
    fixed(4, 29, "昭和の日");
    fixed(5, 3, "憲法記念日");
    fixed(5, 4, "みどりの日");
    fixed(5, 5, "こどもの日");
    nthMonday(7, 3, "海の日");
    fixed(8, 11, "山の日");
    nthMonday(9, 3, "敬老の日");
    fixed(9, equinox(23.2488), "秋分の日");
    nthMonday(10, 2, "スポーツの日");
    fixed(11, 3, "文化の日");
    fixed(11, 23, "勤労感謝の日");

    var all = Object.assign({}, base);
    Object.keys(base).forEach(function (key) {
      var n = Number(key);
      // 祝日が日曜なら、その後の最初の「祝日でない日」が振替休日
      if (dayParts(n).weekday === 0) {
        var sub = n + 1;
        while (base[sub]) sub++;
        all[sub] = "振替休日";
      }
      // 祝日と祝日にはさまれた日は国民の休日
      if (base[n + 2] && !all[n + 1]) all[n + 1] = "国民の休日";
    });
    holidayCache[year] = all;
    return all;
  }

  /** 祝日・振替休日・国民の休日の名前。違えば null（対応範囲外の年も null） */
  function holidayName(n) {
    if (!isHolidaySupported(n)) return null;
    return holidaysOfYear(dayParts(n).year)[n] || null;
  }

  /**
   * 運行日のダイヤの種類を決める。
   * override = { serviceDate: "2026-12-23", dayType } は、その運行日にだけ効く（翌運行日は自動に戻る）。
   * 戻り値: { dayType, manual, reason, supported }
   */
  function dayTypeInfo(serviceDay, override) {
    var weekday = dayParts(serviceDay).weekday;
    var name = holidayName(serviceDay);
    var info = {
      dayType: name || weekday === 0 || weekday === 6 ? "holiday" : "weekday",
      manual: false,
      reason: name || WEEKDAY_NAMES[weekday] + "曜日",
      supported: isHolidaySupported(serviceDay),
    };
    if (override && override.serviceDate === dayKey(serviceDay) && DAY_TYPES.indexOf(override.dayType) >= 0) {
      info.dayType = override.dayType;
      info.manual = true;
    }
    return info;
  }

  // ---- 時刻表の貼り付けの読み取り ------------------------------------------
  //
  // 1 行ごとに、次の規則で読む（画面の説明と同じ）:
  //   A. 「5:12」のようにコロンの直後が 2 けたの数字なら「時刻」。1 行に何本並べてもよい。
  //      「05:12 普通 架空町行」のように後ろの文字は種別・行き先。
  //      「5:12 25」の 25 は、分なのか番線などなのか決められないので、読めない部分として示す。
  //   B. それ以外で、行の先頭が「5」「5時」「5:（直後が数字でない）」なら「時＋分の並び」。
  //      「12快」「12快速・架空町」のように分にくっついた文字は種別・行き先（種別だけのことが多いので 1 つなら種別）。
  //   C. 時だけの行（「5」「5時」）と分だけの行（「12 25 41」）が、表全体で交互に並ぶときだけ、前の行の時の分として読む
  //      （readAlternating）。そうでないとき、時だけの行に続く「数字の並び」は、時から始まるのか分だけなのか
  //      決められないので使わない。
  //   D. 矢印・波線のある行と、時刻と時刻の間が記号だけの行は、発車と到着を区別できないので使わない。
  //      「着」「到着」の付いた時刻も使わない。どの時刻に付くのか決められなければ、行ごと使わない。
  //   E. どれでもない行・部分は issues（level: "error"）に行番号つきで入れる。捨てたことを必ず知らせる。
  //   F. 時の順番が戻る・飛ぶなど、行の読み違いや表の混ざりが疑われるときは confirm つきの warn にする
  //      （画面は、利用者が確かめたと答えるまで登録させない）。

  var KNOWN_TYPE = /普通|各停|各駅|快速|急行|特急|準急|快特|ライナー/;
  // 発車と到着の間などに使われる矢印・波線（全角の ～ は半角の ~ に直したあと）と、時刻の間の横棒
  var ARROW = /[→⇒➡⇨►▶↓~〜〰>]|[\d発]\s*[-‐‑–—―−ー]+\s*\d{1,2}:\d{2}/;
  var ARROW_AT_END = /[→⇒➡⇨►▶↓~〜〰>]\s*$/;
  // 上のほかの矢印の文字（➔ など）。分に付いた印とは区別し、時刻（HH:MM）の行と、数字のない行でだけ見る
  var OTHER_ARROW = /[\u2190-\u21FF\u2794-\u27BF\u27F0-\u27FF\u2900-\u297F\u2B00-\u2B11]/;
  var OTHER_ARROW_AT_END = new RegExp(OTHER_ARROW.source + "\\s*$");
  // 時刻と時刻の間（文字を含まないもの）
  var BETWEEN_CLOCKS = /\d{1,2}:\d{2}(?:\s*発車?)?([^\p{L}\p{N}]+)(?=\d{1,2}:\d{2})/gu;
  var DEPARTURE_WORD = /^(発|発車|出発|発車時刻)$/;
  var DESTINATION = /([^急]行|行き|ゆき|方面)$/; // 「急行」の「行」は行き先ではない

  /** 全角の英数字・記号・空白を半角にし、見えない文字を取り除く */
  function toHalfWidth(text) {
    return String(text)
      .replace(/[\uFF01-\uFF5E]/g, function (c) {
        return String.fromCharCode(c.charCodeAt(0) - 0xfee0);
      })
      .replace(/[\u3000\u00A0]/g, " ")
      .replace(/[\u200B\uFEFF]/g, "");
  }

  function stripParens(text) {
    return text.replace(/^[(\[]+|[)\]]+$/g, "");
  }

  /** 種別・行き先として使える文字か（記号だけのもの・長すぎるものは不可） */
  function isLabel(text) {
    return text.length <= CONFIG.MAX_LABEL && /[^\s\-.\/|:;_~()\[\]・]/.test(text);
  }

  /** 文字の並びを種別と行き先に振り分ける。lone = どちらか分からない 1 つだけの文字をどちらにするか */
  function assignLabels(texts, lone) {
    var out = { type: "", dest: "", rest: [] };
    var unknown = [];
    texts.forEach(function (t) {
      if (!out.dest && DESTINATION.test(t)) out.dest = t.replace(/(行き?|ゆき)$/, "");
      else if (!out.type && KNOWN_TYPE.test(t)) out.type = t;
      else unknown.push(t);
    });
    unknown.forEach(function (t, i) {
      var preferType = !out.type && (out.dest || unknown.length - i > 1 || lone === "type");
      if (preferType) out.type = t;
      else if (!out.dest) out.dest = t;
      else out.rest.push(t);
    });
    return out;
  }

  /** 時（0〜）→ 運行日の時（4〜27）。範囲外は null */
  function toServiceHour(hour) {
    var start = CONFIG.SERVICE_DAY_START_HOUR;
    var h = hour < start ? hour + 24 : hour;
    return h < start + 24 ? h : null;
  }

  function hourRangeMessage() {
    return "時は 0〜" + (CONFIG.SERVICE_DAY_START_HOUR + 23) + " で書いてください";
  }

  function isArrivalWord(text) {
    return /着/.test(text) && !/\d/.test(text);
  }

  /** 時刻と時刻の間に、空白・カンマ・「・」以外の記号だけがあるか（「05:12 … 05:30」など） */
  function hasSymbolBetweenClocks(text) {
    return Array.from(text.matchAll(BETWEEN_CLOCKS)).some(function (m) {
      return /[^\s,、・]/.test(m[1]);
    });
  }

  /**
   * 時刻が 2 つ以上ある行で、離れて書かれた「着」がどの時刻のものか決められないか。
   * 「05:12 発 05:30 着」のように、どの時刻のすぐ後にも「発」か「着」があるときだけ決められる。
   */
  function isArrivalUnclear(tokens) {
    var clocks = 0;
    var marked = 0;
    var arrival = false;
    tokens.forEach(function (token, i) {
      if (/^\d{1,2}:\d{2}/.test(token)) {
        clocks++;
        if (/[発着]$/.test(token)) marked++;
        return;
      }
      var word = stripParens(token);
      if (isArrivalWord(word)) arrival = true;
      if ((isArrivalWord(word) || DEPARTURE_WORD.test(word)) && i > 0 && /^\d{1,2}:\d{2}$/.test(tokens[i - 1])) marked++;
    });
    return arrival && clocks > 1 && marked < clocks;
  }

  function parseClockLine(tokens, line, ctx) {
    if (isArrivalUnclear(tokens)) {
      ctx.issue(line, tokens.join(" "), "「着」がどの時刻のものか決められません。発車時刻だけを貼り付けてください");
      ctx.previousPair = null;
      return;
    }
    var accepted = 0;
    var clockCount = tokens.filter(function (t) {
      return /^\d{1,2}:\d{2}/.test(t);
    }).length;
    var leading = [];
    var current = null;

    function finish() {
      if (!current) return;
      var arrival = current.texts.filter(isArrivalWord)[0];
      if (arrival !== undefined) {
        ctx.issue(line, current.token + " " + arrival, "到着時刻は使いません（発車時刻だけを貼り付けてください）");
        return;
      }
      var texts = current.texts.filter(function (t) {
        if (DEPARTURE_WORD.test(t)) return false;
        if (!/[^始]発$/.test(t)) return true;
        ctx.confirm(line, t, "発車する駅の名前のようなので、行き先には使いません。到着時刻が混ざっていませんか。この駅の発車時刻か確認してください");
        return false;
      });
      if (current.minutes !== null) {
        if (ctx.last && current.minutes < ctx.last.minutes) {
          ctx.confirm(line, current.token, "時刻が前（" + ctx.last.line + " 行目）より戻っています。到着時刻や、平日と土休日の両方が混ざっていませんか");
        }
        ctx.last = { line: line, minutes: current.minutes, kind: "clock" };
        accepted++;
      }
      var labels = assignLabels(texts, "dest");
      labels.rest.forEach(function (t) {
        ctx.issue(line, t, "種別・行き先のどちらか分からないので使いません");
      });
      if (current.minutes !== null) ctx.train(line, current.minutes, labels.type, labels.dest);
    }
    function addText(text) {
      if (!text) return;
      var parts = stripParens(text).split("/").filter(Boolean);
      if (!parts.length) ctx.issue(line, text, "読めません");
      parts.forEach(function (part) {
        // 数字は「第1」のような駅名の一部だけ認める（つながって書かれた時刻や分を、行き先として飲み込まないため）
        if (/[\d:]/.test(part.replace(/第\d+/g, "")) || !isLabel(part)) {
          ctx.issue(line, part, "読めません（時刻のあとの数字だけでは、分かどうか決められません。分を並べるときは「5: 12 25」のように書いてください）");
        } else (current ? current.texts : leading).push(part);
      });
    }

    tokens.forEach(function (token) {
      var m = /^(\d{1,2}):(\d{2})(.*)$/.exec(token);
      if (!m) {
        addText(token);
        return;
      }
      finish();
      // 時刻が 1 つだけの行なら、前に書かれた文字もその電車のもの
      current = { token: m[1] + ":" + m[2], minutes: null, texts: clockCount === 1 ? leading : [] };
      var hour = toServiceHour(Number(m[1]));
      var rest = m[3];
      if (/^[\d:]/.test(rest)) ctx.issue(line, token, "時刻として読めません");
      else if (rest.charAt(0) === "着") ctx.issue(line, token, "到着時刻は使いません（発車時刻だけを貼り付けてください）");
      else if (hour === null) ctx.issue(line, token, hourRangeMessage());
      else if (Number(m[2]) > 59) ctx.issue(line, token, "分は 0〜59 で書いてください");
      else {
        current.minutes = hour * 60 + Number(m[2]);
        addText(rest.replace(/^発/, ""));
      }
    });
    finish();
    if (clockCount !== 1) {
      leading.forEach(function (t) {
        if (!DEPARTURE_WORD.test(t)) ctx.issue(line, t, "どの時刻の種別・行き先か分かりません");
      });
    }
    // 時刻が 2 つずつの行が続くのは、発車と到着の 2 列の表かもしれない
    var isPair = clockCount === 2 && accepted === 2;
    if (isPair && ctx.previousPair && !ctx.pairWarned) {
      ctx.confirm(
        ctx.previousPair,
        "時刻が 2 つの行",
        "時刻が 2 つずつの行が続いています。到着時刻が混ざっていませんか。発車と到着の 2 列の表なら、発車時刻だけを貼り付けてください"
      );
      ctx.pairWarned = true;
    }
    ctx.previousPair = isPair ? line : null;
  }

  /** 「12」「12快」「快速12」などを読む。戻り値: { minute, type, dest } か { error } */
  function readMinuteToken(token) {
    var t = /^(\D*)(\d{1,2})分?(\D*)$/.exec(token);
    if (!t) return { error: "分として読めません" };
    var before = stripParens(t[1]);
    var after = stripParens(t[3]).replace(/^発$/, "");
    if (Number(t[2]) > 59) return { error: "分は 0〜59 で書いてください" };
    var parts = (before || after).split(/[・\/]/).filter(Boolean);
    if (parts.some(isArrivalWord)) return { error: "到着時刻は使いません（発車時刻だけを貼り付けてください）" };
    var labels = assignLabels(parts, "type");
    if ((before && after) || ((before || after) && !parts.length) || !parts.every(isLabel) || labels.rest.length) {
      return { error: "分についている文字を、種別・行き先として読めません" };
    }
    return { minute: Number(t[2]), type: labels.type, dest: labels.dest };
  }

  /** 分の並びの文字を 1 つずつに分ける */
  function minuteTokens(text) {
    return splitTokens(text.replace(/(\d)・(?=\d)/g, "$1 "));
  }

  function readMinutes(tokens, hour, line, ctx) {
    var previous = -1;
    var warned = false;
    tokens.forEach(function (token) {
      var t = readMinuteToken(token);
      if (t.error) {
        ctx.issue(line, token, t.error);
        return;
      }
      if (t.minute < previous && !warned) {
        ctx.confirm(line, token, "分が小さい順に並んでいません。別の時の分が混ざっていないか確認してください");
        warned = true;
      }
      previous = t.minute;
      ctx.train(line, hour * 60 + t.minute, t.type, t.dest);
    });
    return previous;
  }

  /**
   * 時の順番を前の行と比べ、おかしければ知らせる（運行日の順に 4〜27 時。23 → 0 は正常）。
   * kind: "bare" =「5 12 25」, "marked" =「5時 12 25」「5: 12 25」, "lone" = 時だけの行
   */
  function checkHourOrder(line, label, hour, kind, ctx) {
    var last = ctx.last;
    if (!last || (kind === "lone" && last.kind === "lone")) return;
    var lastHour = Math.floor(last.minutes / 60);
    var where = "前（" + last.line + " 行目）の " + (lastHour % 24) + " 時";
    if (hour < lastHour) {
      ctx.confirm(line, label, where + "より時が戻っています。前の行の分の続きや、到着時刻、平日と土休日の両方が混ざっていませんか");
    } else if (hour - lastHour >= 2) {
      ctx.confirm(line, label, where + "から時が飛んでいます。前の行の分の続きを、時として読んでいないか確認してください");
    } else if (hour === lastHour && (last.kind === "bare" || last.kind === "marked") && kind !== "lone") {
      ctx.confirm(line, label, last.line + " 行目にも同じ時があります。到着時刻や、平日と土休日の両方が混ざっていませんか");
    } else if (kind === "bare" && last.kind === "marked") {
      ctx.confirm(line, label, "前の行と時の書き方が違います。前の行の分の続きを、時として読んでいないか確認してください");
    }
  }

  var LONE_MESSAGE = "数字が 1 つだけの行は、時なのか分なのか決められません。「5 12 25」のように、時と分を 1 行にまとめてください（電車のない時だけの行は、消してかまいません）";

  function parseHourLine(row, ctx) {
    var line = row.line;
    if (row.kind === "other" || row.kind === "text") {
      ctx.issue(line, row.text, "時刻として読めません（例: 「5 12 25 41」「05:12」）");
      if (/着/.test(row.text)) ctx.confirm(line, row.text, "「着」と書かれています。到着時刻が混ざっていませんか。発車時刻だけを貼り付けてください");
      return;
    }
    var hour = toServiceHour(Number(row.head));
    if (row.kind === "lone") {
      ctx.issue(line, row.text, LONE_MESSAGE);
      ctx.unsureAfter = line;
      if (hour !== null) {
        checkHourOrder(line, row.text, hour, "lone", ctx);
        ctx.last = { line: line, minutes: hour * 60, kind: "lone" };
      }
      return;
    }
    if (row.kind === "marked") ctx.unsureAfter = null;
    else if (ctx.unsureAfter) {
      ctx.issue(
        line,
        row.text,
        ctx.unsureAfter + " 行目が時だけの行なので、この行が時から始まるのか、分だけなのか決められません。「5時 12 25」のように、時に「時」を付けて 1 行にまとめてください"
      );
      return;
    }
    if (hour === null) {
      ctx.issue(line, row.text, hourRangeMessage());
      return;
    }
    checkHourOrder(line, row.head + "時", hour, row.kind, ctx);
    var lastMinute = readMinutes(minuteTokens(row.rest), hour, line, ctx);
    ctx.last = { line: line, minutes: hour * 60 + Math.max(0, lastMinute), kind: row.kind };
  }

  /**
   * 時だけの行と分だけの行が、表全体で一貫して交互に並んでいるときだけ読む。読めたら true。
   * 条件: 1 行目から「時・分・時・分…」で終わりまで続く／時が 1 つずつ増える／分の行はすべて読めて小さい順／
   *       分が 2 つ以上ある行が 1 つはある（1 マス 1 行の表と区別するため）／
   *       「5 12 25」形式の行として読んでも時の順番が通る、ということがない（どちらとも読めるなら推測しない）。
   */
  function readAlternating(rows, ctx) {
    var body = rows.filter(function (r) {
      return r.kind !== "text"; // 「平日」などの見出し（数字なし）は並びに関係しない
    });
    if (body.length < 2 || body.length % 2) return false;
    var pairs = [];
    var several = false;
    var asRows = true; // どの行も時から始まると読んでも順番が通るか
    var lastRowHour = 0;
    for (var i = 0; i < body.length; i++) {
      var row = body[i];
      var hour = row.head === undefined ? null : toServiceHour(Number(row.head));
      if (hour === null || hour < lastRowHour) asRows = false;
      else lastRowHour = hour;
      if (i % 2 === 0) {
        if (row.kind !== "lone" || hour === null) return false;
        if (pairs.length && hour !== pairs[pairs.length - 1].hour + 1) return false;
        pairs.push({ hour: hour, row: row });
        continue;
      }
      if (["lone", "bare", "other"].indexOf(row.kind) < 0) return false;
      var tokens = minuteTokens(row.text);
      var minutes = tokens.map(function (t) {
        return readMinuteToken(t).minute;
      });
      for (var k = 0; k < minutes.length; k++) {
        if (minutes[k] === undefined || (k && minutes[k] < minutes[k - 1])) return false;
      }
      if (tokens.length > 1) several = true;
      pairs[pairs.length - 1].tokens = tokens;
      pairs[pairs.length - 1].line = row.line;
    }
    if (!several || asRows) return false;
    rows.forEach(function (r) {
      if (r.kind === "text") parseHourLine(r, ctx);
    });
    ctx.issue(
      pairs[0].row.line,
      pairs[0].row.text,
      "時だけの行と分だけの行が交互に並んでいると読みました（" + pairs[0].line + " 行目は " + Number(pairs[0].row.head) + " 時の分）。下の一覧で確かめてください",
      "warn"
    );
    pairs.forEach(function (p) {
      readMinutes(p.tokens, p.hour, p.line, ctx);
    });
    return true;
  }

  /** 行の種類を決める。時から始まる行は head に時、rest に残りを入れる */
  function classifyLine(text, line) {
    var row = { line: line, text: text, kind: "other" };
    var m;
    if (ARROW.test(text)) row.kind = "arrow";
    else if (splitTokens(text).some(function (t) { return /^\d{1,2}:\d{2}/.test(t); })) row.kind = "clock";
    else if ((m = /^(\d{1,2})\s*(?:時台?|:)?[\s,、]*$/.exec(text))) row.kind = "lone";
    else if ((m = /^(\d{1,2})\s*(?:時台?|:(?!\d))\s*(.+)$/.exec(text))) row.kind = "marked";
    else if ((m = /^(\d{1,2})[\s,、]+(.+)$/.exec(text))) row.kind = "bare";
    else if (!/\d/.test(text)) row.kind = "text";
    if ((row.kind === "clock" && hasSymbolBetweenClocks(text)) || ((row.kind === "clock" || row.kind === "text") && OTHER_ARROW.test(text))) row.kind = "arrow";
    if (m) {
      row.head = m[1];
      row.rest = m[2] || "";
    }
    return row;
  }

  function splitTokens(text) {
    return text.split(/[\s,、]+/).filter(Boolean);
  }

  /**
   * 貼り付けた時刻表を読む。
   * 戻り値: { trains: [{ minutes, type, dest }]（早い順）, issues: [{ line, text, message, level }] }
   *   level "error" = 読めずに使わなかった部分 / "warn" = 読んだが確認してほしい部分
   *   confirm: true の warn は、読み違いが疑われるので、利用者が確かめるまで登録させない
   */
  function parseTimetable(text) {
    var trains = [];
    var issues = [];
    var seen = new Map();
    var ctx = {
      last: null, // 直前に読んだ行 { line, minutes, kind }
      previousPair: null, // 直前の時刻の行が、時刻 2 つの行ならその行番号
      pairWarned: false,
      unsureAfter: null, // 時だけの行のあとで、数字の並びの読み方が決められない間、その行番号
      confirm: function (line, part, message) {
        issues.push({ line: line, text: part, message: message, level: "warn", confirm: true });
      },
      issue: function (line, part, message, level) {
        issues.push({ line: line, text: part, message: message, level: level || "error" });
      },
      train: function (line, minutes, type, dest) {
        var key = JSON.stringify([minutes, type, dest]);
        if (seen.has(key)) {
          ctx.issue(line, formatServiceTime(minutes), seen.get(key) + " 行目と同じ電車なので 1 本にまとめました", "warn");
          return;
        }
        seen.set(key, line);
        trains.push({ minutes: minutes, type: type, dest: dest });
      },
    };
    if (String(text).length > CONFIG.MAX_TIMETABLE_CHARS) {
      ctx.issue(1, "", "文字が多すぎます（" + CONFIG.MAX_TIMETABLE_CHARS + " 文字まで）");
      return { trains: trains, issues: issues };
    }
    var rows = [];
    toHalfWidth(text)
      .split(/\r\n|\r|\n/)
      .forEach(function (raw, i) {
        var line = raw.trim();
        if (!line) return;
        // 「5時12分」は「5:12」と同じ
        line = line.replace(/(^|[^\d])(\d{1,2})時(\d{1,2})分/g, function (all, head, h, m) {
          return head + h + ":" + pad2(Number(m));
        });
        rows.push(classifyLine(line, i + 1));
      });
    if (!readAlternating(rows, ctx)) {
      rows.forEach(function (row, i) {
        if (row.kind === "arrow" || (i && rows[i - 1].kind === "arrow" && (ARROW_AT_END.test(rows[i - 1].text) || OTHER_ARROW_AT_END.test(rows[i - 1].text)))) {
          ctx.issue(row.line, row.text, "矢印や波線などの記号があり、発車と到着を区別できません。発車時刻だけを貼り付けてください");
        } else if (row.kind === "clock") {
          ctx.unsureAfter = null;
          parseClockLine(splitTokens(row.text), row.line, ctx);
        } else parseHourLine(row, ctx);
      });
    }
    issues.sort(function (a, b) {
      return a.line - b.line;
    });
    trains.sort(function (a, b) {
      return a.minutes - b.minutes;
    });
    return { trains: trains, issues: issues };
  }

  /**
   * 登録の前に、利用者に「見比べて確かめた」と答えてもらう必要があるか。
   * 読めなかった部分があると、その前後の行を読み違えていることがあるので、そのときも必要とする。
   */
  function needsConfirmation(issues) {
    return issues.some(function (x) {
      return x.level === "error" || x.confirm;
    });
  }

  /** 登録前の確認用のまとめ: { count, first, last, hours: [{ hour, trains }] } */
  function summarizeTrains(trains) {
    var hours = [];
    trains.forEach(function (t) {
      var hour = Math.floor(t.minutes / 60);
      var last = hours[hours.length - 1];
      if (!last || last.hour !== hour) hours.push((last = { hour: hour, trains: [] }));
      last.trains.push(t);
    });
    return {
      count: trains.length,
      first: trains.length ? trains[0].minutes : null,
      last: trains.length ? trains[trains.length - 1].minutes : null,
      hours: hours,
    };
  }

  var trainsCache = new Map();

  /** 時刻表の文字 → 電車の一覧（毎秒呼ばれるので結果を覚えておく） */
  function trainsOf(text) {
    if (!text) return [];
    if (!trainsCache.has(text)) {
      if (trainsCache.size >= 200) trainsCache.clear();
      trainsCache.set(text, parseTimetable(text).trains);
    }
    return trainsCache.get(text);
  }

  // ---- 次の電車と乗り継ぎ --------------------------------------------------

  /**
   * fromMs 以降（ちょうどを含む。秒未満は切り捨て）に出る電車を count 本まで返す。
   * 途中の運行日の時刻表が未登録なら、そこで止めて missing に入れる（別の日の電車を黙って出さない）。
   * 戻り値: { trains: [{ departMs, serviceDay, dayType, type, dest, isFirst, isLast }], missing: null | { serviceDay, dayType } }
   */
  function nextTrains(segment, fromMs, count, override) {
    var from = floorSecond(fromMs);
    var start = serviceDayOf(from);
    var found = [];
    for (var day = start; day < start + CONFIG.LOOKAHEAD_DAYS; day++) {
      var dayType = dayTypeInfo(day, override).dayType;
      var trains = trainsOf(segment.timetable[dayType]);
      if (!trains.length) return { trains: found, missing: { serviceDay: day, dayType: dayType } };
      for (var i = 0; i < trains.length; i++) {
        var departMs = departureMs(day, trains[i].minutes);
        if (departMs < from) continue;
        found.push({
          departMs: departMs,
          serviceDay: day,
          dayType: dayType,
          type: trains[i].type,
          dest: trains[i].dest,
          isFirst: trains[i].minutes === trains[0].minutes,
          isLast: trains[i].minutes === trains[trains.length - 1].minutes,
        });
        if (found.length === count) return { trains: found, missing: null };
      }
    }
    return { trains: found, missing: null };
  }

  /**
   * いまから各区間を順にたどる。skip = 先頭区間で見送る本数。
   * 到着 = 発車 + 乗車時間、次の区間は「到着 + 徒歩・乗換時間」以降（ちょうどは間に合う）に出る最初の電車。
   * 戻り値: { legs: [{ segmentId, from, to, line, train, departMs, arriveMs, readyMs }], arriveMs, problems }
   *   problems = [{ segmentId, kind: "timetable" | "ride" | "transfer", dayType, serviceDay }]
   *   足りないものがあれば、たどれた所までの legs と、残りの区間も含めた足りないものの一覧を返す。
   */
  function planItinerary(route, nowMs, override, skip) {
    var legs = [];
    var problems = [];
    var segments = route.segments;
    var at = floorSecond(nowMs); // 次の駅で乗れるようになる時刻。分からなくなったら null
    var stoppedDay = serviceDayOf(at);

    segments.forEach(function (segment, index) {
      var isLast = index === segments.length - 1;
      var leg = null;
      if (at !== null) {
        stoppedDay = serviceDayOf(at);
        var need = index === 0 ? (skip || 0) + 1 : 1;
        var next = nextTrains(segment, at, need, override);
        if (next.trains.length === need) {
          var train = next.trains[need - 1];
          leg = {
            segmentId: segment.id,
            from: segment.from,
            to: segment.to,
            line: segment.line,
            train: train,
            departMs: train.departMs,
            arriveMs: null,
            readyMs: null,
          };
          legs.push(leg);
          stoppedDay = train.serviceDay;
        } else if (next.missing) {
          problems.push({ segmentId: segment.id, kind: "timetable", dayType: next.missing.dayType, serviceDay: next.missing.serviceDay });
        }
      } else {
        // 時刻が分からなくなった先の区間は、止まった運行日のダイヤが登録済みかだけ確かめる
        var dayType = dayTypeInfo(stoppedDay, override).dayType;
        if (!trainsOf(segment.timetable[dayType]).length) {
          problems.push({ segmentId: segment.id, kind: "timetable", dayType: dayType, serviceDay: stoppedDay });
        }
      }
      if (segment.rideMinutes === null) problems.push({ segmentId: segment.id, kind: "ride" });
      if (!isLast && segment.transferMinutes === null) problems.push({ segmentId: segment.id, kind: "transfer" });

      at = null;
      if (leg && segment.rideMinutes !== null) {
        leg.arriveMs = leg.departMs + segment.rideMinutes * MINUTE;
        if (!isLast && segment.transferMinutes !== null) {
          leg.readyMs = leg.arriveMs + segment.transferMinutes * MINUTE;
          at = leg.readyMs;
        }
      }
    });
    var complete = segments.length > 0 && legs.length === segments.length;
    return { legs: legs, arriveMs: complete ? legs[legs.length - 1].arriveMs : null, problems: problems };
  }

  // ---- 登録データ ----------------------------------------------------------

  function emptyTimetable() {
    return { weekday: "", holiday: "" };
  }

  /** 最初は何も登録されていない。駅名などの例は入れない（公開するファイルに、使う人の経路を書かないため） */
  function initialData() {
    return { activeRouteId: null, routes: [] };
  }

  function isObject(x) {
    return typeof x === "object" && x !== null && !Array.isArray(x);
  }

  /**
   * 保存データ・読み込みファイルの中身を確かめ、知っている項目だけを写した新しいデータを作る。
   * 戻り値: { data, error }（だめなら data = null、error に理由）
   */
  function validateData(raw) {
    var ids = new Set();
    function fail(message) {
      throw new RangeError(message);
    }
    function text(value, where, required) {
      if (typeof value !== "string") fail(where + "が文字ではありません");
      if (value.length > CONFIG.MAX_NAME) fail(where + "が長すぎます（" + CONFIG.MAX_NAME + " 文字まで）");
      if (required && !value.trim()) fail(where + "が空です");
      return value;
    }
    function id(value, prefix, where) {
      if (typeof value !== "string" || !new RegExp("^" + prefix + "-[1-9]\\d{0,8}$").test(value)) fail(where + "の番号（id）が正しくありません");
      if (ids.has(value)) fail(where + "の番号（id）が重なっています");
      ids.add(value);
      return value;
    }
    function minutes(value, min, max, where) {
      if (value === null) return null;
      if (!Number.isInteger(value) || value < min || value > max) fail(where + "は " + min + "〜" + max + " の整数にしてください");
      return value;
    }
    function timetable(value, where) {
      if (typeof value !== "string") fail(where + "が文字ではありません");
      if (value !== "" && !parseTimetable(value).trains.length) fail(where + "に読める時刻がありません");
      return value;
    }
    try {
      if (!isObject(raw)) fail("データの形が違います");
      if (raw.app !== CONFIG.APP_ID) fail("このアプリのデータではありません");
      if (raw.version !== CONFIG.DATA_VERSION) fail("対応していないバージョンのデータです");
      if (!Array.isArray(raw.routes) || raw.routes.length > CONFIG.MAX_ROUTES) fail("ルートの一覧が正しくありません");
      var routes = raw.routes.map(function (r, i) {
        var where = i + 1 + " 番目のルート";
        if (!isObject(r)) fail(where + "の形が違います");
        if (!Array.isArray(r.segments) || r.segments.length > CONFIG.MAX_SEGMENTS) fail(where + "の区間の一覧が正しくありません");
        return {
          id: id(r.id, "route", where),
          name: text(r.name, where + "の名前", true),
          segments: r.segments.map(function (s, k) {
            var at = where + "の " + (k + 1) + " 番目の区間";
            if (!isObject(s) || !isObject(s.timetable)) fail(at + "の形が違います");
            return {
              id: id(s.id, "seg", at),
              from: text(s.from, at + "の乗る駅", true),
              to: text(s.to, at + "の降りる駅", true),
              line: text(s.line, at + "の路線", false),
              direction: text(s.direction, at + "の方面", false),
              rideMinutes: minutes(s.rideMinutes, 1, CONFIG.MAX_RIDE, at + "の乗車時間"),
              transferMinutes: minutes(s.transferMinutes, 0, CONFIG.MAX_TRANSFER, at + "の徒歩・乗換時間"),
              timetable: {
                weekday: timetable(s.timetable.weekday, at + "の平日の時刻表"),
                holiday: timetable(s.timetable.holiday, at + "の土休日の時刻表"),
              },
            };
          }),
        };
      });
      var active = routes.some(function (r) {
        return r.id === raw.activeRouteId;
      });
      return { data: { activeRouteId: active ? raw.activeRouteId : routes.length ? routes[0].id : null, routes: routes }, error: null };
    } catch (e) {
      if (!(e instanceof RangeError)) throw e;
      return { data: null, error: e.message };
    }
  }

  /** データ → 保存・書き出し用の文字 */
  function serializeData(data) {
    return JSON.stringify(
      { app: CONFIG.APP_ID, version: CONFIG.DATA_VERSION, activeRouteId: data.activeRouteId, routes: data.routes },
      null,
      2
    );
  }

  /** 保存・書き出しの文字 → { data, error } */
  function parseData(text) {
    if (typeof text !== "string" || text.length > CONFIG.MAX_IMPORT_CHARS) return { data: null, error: "データが大きすぎます" };
    var raw;
    try {
      raw = JSON.parse(text.replace(/^\uFEFF/, ""));
    } catch (e) {
      return { data: null, error: "JSON として読めません（ファイルが途中で切れているか、別のファイルです）" };
    }
    return validateData(raw);
  }

  /** 置き換え前の確認用: { routes, segments, timetables, names } */
  function summarizeData(data) {
    var out = { routes: data.routes.length, segments: 0, timetables: 0, names: [] };
    data.routes.forEach(function (r) {
      out.names.push(r.name);
      out.segments += r.segments.length;
      r.segments.forEach(function (s) {
        DAY_TYPES.forEach(function (d) {
          if (s.timetable[d]) out.timetables++;
        });
      });
    });
    return out;
  }

  /** 分の入力欄の文字 → { ok, value }。空なら未入力（null）。全角数字も可 */
  function parseMinutesInput(text, min, max) {
    var s = toHalfWidth(text).trim().replace(/\s*分$/, "");
    if (s === "") return { ok: true, value: null };
    if (!/^\d{1,4}$/.test(s) || Number(s) < min || Number(s) > max) return { ok: false, value: null };
    return { ok: true, value: Number(s) };
  }

  // ---- 登録データの変更（元のデータは変えず、新しいデータを返す。対象がなければ null） ----

  function clone(data) {
    return JSON.parse(JSON.stringify(data));
  }

  function indexById(list, id) {
    return list.findIndex(function (x) {
      return x.id === id;
    });
  }

  function findRoute(data, routeId) {
    return data.routes[indexById(data.routes, routeId)] || null;
  }

  function findSegment(data, segmentId) {
    for (var i = 0; i < data.routes.length; i++) {
      var k = indexById(data.routes[i].segments, segmentId);
      if (k >= 0) return data.routes[i].segments[k];
    }
    return null;
  }

  var MAX_ID = 999999999; // validateData が認める 9 けたまで

  function nextId(list, prefix) {
    var max = 0;
    list.forEach(function (x) {
      max = Math.max(max, Number(x.id.slice(prefix.length + 1)));
    });
    var n = max + 1;
    if (n > MAX_ID) {
      // 上限まで使われていたら、空いている番号を使う
      var used = new Set(list.map(function (x) { return x.id; }));
      n = 1;
      while (used.has(prefix + "-" + n)) n++;
    }
    return prefix + "-" + n;
  }

  function moveItem(list, index, delta) {
    var to = index + delta;
    if (index < 0 || to < 0 || to >= list.length) return false;
    list.splice(to, 0, list.splice(index, 1)[0]);
    return true;
  }

  function addRoute(data, name) {
    if (data.routes.length >= CONFIG.MAX_ROUTES) return null;
    var next = clone(data);
    var id = nextId(next.routes, "route");
    next.routes.push({ id: id, name: name, segments: [] });
    next.activeRouteId = id;
    return next;
  }

  function renameRoute(data, routeId, name) {
    var next = clone(data);
    var route = findRoute(next, routeId);
    if (!route) return null;
    route.name = name;
    return next;
  }

  function selectRoute(data, routeId) {
    if (!findRoute(data, routeId)) return null;
    var next = clone(data);
    next.activeRouteId = routeId;
    return next;
  }

  function removeRoute(data, routeId) {
    var next = clone(data);
    var i = indexById(next.routes, routeId);
    if (i < 0) return null;
    next.routes.splice(i, 1);
    if (next.activeRouteId === routeId) {
      var neighbor = next.routes[Math.min(i, next.routes.length - 1)];
      next.activeRouteId = neighbor ? neighbor.id : null;
    }
    return next;
  }

  function moveRoute(data, routeId, delta) {
    var next = clone(data);
    return moveItem(next.routes, indexById(next.routes, routeId), delta) ? next : null;
  }

  /**
   * 区間の並びを変える。徒歩・乗換時間は「次の区間まで」の値なので、
   * 次の区間が別のものに変わった所は未入力に戻す（違う駅への時間を使わないため）。
   */
  function changeSegments(data, routeId, change) {
    var next = clone(data);
    var route = findRoute(next, routeId);
    if (!route) return null;
    function followers() {
      var map = {};
      route.segments.forEach(function (s, i) {
        map[s.id] = i + 1 < route.segments.length ? route.segments[i + 1].id : null;
      });
      return map;
    }
    var before = followers();
    if (change(route.segments, next) === false) return null;
    var after = followers();
    route.segments.forEach(function (s) {
      if (s.id in before && before[s.id] !== after[s.id]) s.transferMinutes = null;
    });
    return next;
  }

  /** fields = { from, to, line, direction, rideMinutes, transferMinutes } */
  function addSegment(data, routeId, fields) {
    return changeSegments(data, routeId, function (segments, next) {
      if (segments.length >= CONFIG.MAX_SEGMENTS) return false;
      var all = [];
      next.routes.forEach(function (r) {
        all = all.concat(r.segments);
      });
      segments.push(Object.assign({ id: nextId(all, "seg") }, fields, { timetable: emptyTimetable() }));
    });
  }

  /**
   * 区間の fields（変える項目だけ）で駅・路線・方面が変わるとき、前の内容のための値で登録済みのものを返す。
   * 同じ fields で新しく入れ直す値は含めない。戻り値: [{ segmentId, key }]（対象の区間がなければ null）
   *   key = "weekday" / "holiday"（時刻表）/ "rideMinutes" / "transferMinutes"
   */
  function staleAfterEdit(data, segmentId, fields) {
    var segment = findSegment(data, segmentId);
    if (!segment) return null;
    function changed(name) {
      return name in fields && fields[name] !== segment[name];
    }
    var stale = [];
    function add(target, key) {
      var value = DAY_TYPES.indexOf(key) >= 0 ? target.timetable[key] : target[key];
      if (value === null || value === "" || (target === segment && changed(key))) return;
      stale.push({ segmentId: target.id, key: key });
    }
    if (changed("from") || changed("to") || changed("line") || changed("direction")) {
      add(segment, "weekday");
      add(segment, "holiday");
      add(segment, "rideMinutes");
    }
    if (changed("to")) add(segment, "transferMinutes");
    if (changed("from")) {
      data.routes.forEach(function (r) {
        var i = indexById(r.segments, segmentId);
        if (i > 0) add(r.segments[i - 1], "transferMinutes");
      });
    }
    return stale;
  }

  /**
   * fields = 変える項目だけ。駅・路線・方面が変わるときは、前の内容のための値（staleAfterEdit）を未入力に戻す。
   * 誤字の修正などで残してよいと利用者が答えたときだけ keepStale = true にする。
   */
  function updateSegment(data, segmentId, fields, keepStale) {
    var stale = staleAfterEdit(data, segmentId, fields);
    if (!stale) return null;
    var next = clone(data);
    if (!keepStale) {
      stale.forEach(function (x) {
        var target = findSegment(next, x.segmentId);
        if (DAY_TYPES.indexOf(x.key) >= 0) target.timetable[x.key] = "";
        else target[x.key] = null;
      });
    }
    Object.assign(findSegment(next, segmentId), fields);
    return next;
  }

  function removeSegment(data, routeId, segmentId) {
    return changeSegments(data, routeId, function (segments) {
      var i = indexById(segments, segmentId);
      if (i < 0) return false;
      segments.splice(i, 1);
    });
  }

  function moveSegment(data, routeId, segmentId, delta) {
    return changeSegments(data, routeId, function (segments) {
      return moveItem(segments, indexById(segments, segmentId), delta);
    });
  }

  /** 時刻表の前提になる、乗る駅・降りる駅・路線・方面が同じか */
  function sameStations(a, b) {
    return ["from", "to", "line", "direction"].every(function (name) {
      return a[name] === b[name];
    });
  }

  /** expected = 時刻表を貼り付け始めたときの区間。駅・路線・方面がいまと違えば、登録せず null */
  function setTimetable(data, segmentId, dayType, text, expected) {
    var next = clone(data);
    var segment = findSegment(next, segmentId);
    if (!segment || DAY_TYPES.indexOf(dayType) < 0) return null;
    if (expected && !sameStations(segment, expected)) return null;
    segment.timetable[dayType] = text;
    return next;
  }

  // ---- 保存 ----------------------------------------------------------------

  /** 戻り値: { ok, value }（使えない保存先なら ok = false） */
  function readItem(storage, key) {
    try {
      if (!storage) return { ok: false, value: null };
      return { ok: true, value: storage.getItem(key) };
    } catch (e) {
      return { ok: false, value: null };
    }
  }

  function writeItem(storage, key, value) {
    try {
      if (!storage) return false;
      storage.setItem(key, value);
      return true;
    } catch (e) {
      return false;
    }
  }

  /**
   * 登録データの置き場所。status は次のどれか:
   *   "ok"     保存できている（まだ何も保存していない最初の状態も含む）
   *   "broken" 保存されていたデータが読めない。元データを守るため、startSaving を呼ぶまで保存しない
   *   "unsaved" 保存先が使えない・いっぱい（画面では使えるが、閉じると消える）
   *   "conflict" この画面に保存できていない変更がある間に、別のタブが保存した。どちらも黙って消さないよう、
   *              takeStored を呼ぶまで画面の内容を残し、保存もしない
   * dirty = 画面の内容に、保存できていない変更がある
   */
  function createStore(storage) {
    var store = { data: initialData(), raw: null, status: "ok", error: null, dirty: false };

    function adopt(raw) {
      store.raw = raw;
      if (raw === null) {
        // まだ保存がない、または別のタブなどで消された。守るべき元データはない
        store.status = store.dirty ? "unsaved" : "ok";
        return;
      }
      var parsed = parseData(raw);
      store.error = parsed.error;
      store.status = parsed.data ? "ok" : "broken";
      if (parsed.data) {
        store.data = parsed.data;
        store.dirty = false;
      }
    }

    function write() {
      var text = serializeData(store.data);
      if (writeItem(storage, CONFIG.DATA_KEY, text)) {
        store.raw = text;
        store.status = "ok";
        store.error = null;
        store.dirty = false;
        return true;
      }
      store.status = "unsaved";
      store.dirty = true;
      return false;
    }

    /** 別のタブで保存されていたら取り込む。画面の表示を変える必要があれば true */
    store.sync = function () {
      if (store.status === "conflict") return false;
      var read = readItem(storage, CONFIG.DATA_KEY);
      if (!read.ok || read.value === store.raw) return false;
      if (store.dirty && read.value !== null) {
        store.status = "conflict";
        return true;
      }
      var before = store.status;
      adopt(read.value);
      return read.value !== null || store.status !== before;
    };

    /**
     * 画面の未保存の変更を捨てて、保存されている内容を取り込む（利用者が選んだときだけ呼ぶ）。取り込めたら true。
     * false なら画面の内容は残っていて、status が理由を表す:
     *   "broken" 保存側が壊れている / "ok" 保存側が消えていたので、画面の内容を保存した / そのほか 保存先が使えない
     */
    store.takeStored = function () {
      var read = readItem(storage, CONFIG.DATA_KEY);
      if (!read.ok) return false;
      adopt(read.value);
      if (read.value === null) write();
      return read.value !== null && store.status === "ok";
    };

    /** change(data) の結果を保存する。戻り値 false = 対象が見つからず何もしなかった */
    store.commit = function (change) {
      store.sync();
      var next = change(store.data);
      if (!next) return false;
      store.data = next;
      if (store.status === "broken" || store.status === "conflict") store.dirty = true;
      else write();
      return true;
    };

    /**
     * 壊れた元データを別の名前で残してから、いまの内容の保存を始める。残せなければ何もせず false。
     * その間に別のタブが保存していたら、上書きせずに取り込み（画面に未保存の変更があれば "conflict" にし）、false。
     */
    store.startSaving = function (nowMs) {
      if (store.sync() || store.status === "conflict") return false;
      if (store.status === "broken") {
        var key = CONFIG.BROKEN_KEY_PREFIX + nowMs;
        if (!writeItem(storage, key, store.raw) || readItem(storage, key).value !== store.raw) return false;
      }
      return write();
    };

    var first = readItem(storage, CONFIG.DATA_KEY);
    if (first.ok) adopt(first.value);
    else store.status = "unsaved";
    return store;
  }

  /** ダイヤの手動切り替え。なければ・壊れていれば null */
  function loadOverride(storage) {
    var read = readItem(storage, CONFIG.OVERRIDE_KEY);
    if (!read.value) return null;
    try {
      var o = JSON.parse(read.value);
      if (!isObject(o) || typeof o.serviceDate !== "string" || DAY_TYPES.indexOf(o.dayType) < 0) return null;
      return { serviceDate: o.serviceDate, dayType: o.dayType };
    } catch (e) {
      return null;
    }
  }

  /** いまの運行日だけに効く手動切り替えを作る。dayType が "auto" なら null（自動） */
  function makeOverride(dayType, nowMs) {
    if (DAY_TYPES.indexOf(dayType) < 0) return null;
    return { serviceDate: dayKey(serviceDayOf(nowMs)), dayType: dayType };
  }

  function saveOverride(storage, override) {
    return writeItem(storage, CONFIG.OVERRIDE_KEY, override ? JSON.stringify(override) : "");
  }

  var api = {
    CONFIG: CONFIG,
    DAY_TYPES: DAY_TYPES,
    DAY_TYPE_LABEL: DAY_TYPE_LABEL,
    dayNumber: dayNumber,
    dayKey: dayKey,
    serviceDayOf: serviceDayOf,
    departureMs: departureMs,
    floorSecond: floorSecond,
    formatClock: formatClock,
    formatDay: formatDay,
    formatMoment: formatMoment,
    formatRemaining: formatRemaining,
    formatServiceTime: formatServiceTime,
    holidayName: holidayName,
    dayTypeInfo: dayTypeInfo,
    parseTimetable: parseTimetable,
    needsConfirmation: needsConfirmation,
    summarizeTrains: summarizeTrains,
    trainsOf: trainsOf,
    nextTrains: nextTrains,
    planItinerary: planItinerary,
    initialData: initialData,
    validateData: validateData,
    serializeData: serializeData,
    parseData: parseData,
    summarizeData: summarizeData,
    parseMinutesInput: parseMinutesInput,
    findRoute: findRoute,
    findSegment: findSegment,
    addRoute: addRoute,
    renameRoute: renameRoute,
    selectRoute: selectRoute,
    removeRoute: removeRoute,
    moveRoute: moveRoute,
    addSegment: addSegment,
    staleAfterEdit: staleAfterEdit,
    updateSegment: updateSegment,
    removeSegment: removeSegment,
    moveSegment: moveSegment,
    setTimetable: setTimetable,
    createStore: createStore,
    loadOverride: loadOverride,
    makeOverride: makeOverride,
    saveOverride: saveOverride,
  };

  if (typeof module !== "undefined" && module.exports) {
    module.exports = api;
  }
  if (typeof window !== "undefined") {
    window.TrainCountdown = api;
  }
})();
