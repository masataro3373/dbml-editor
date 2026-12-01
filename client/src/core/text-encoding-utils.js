// 日本語コメント: テキスト文字コード自動認識・デコードユーティリティ (src/core/text-encoding-utils.js)
// Shift_JIS (CP932 / windows-31j) / EUC-JP / UTF-8 / UTF-16 の自動判定と CJK 誤判定対策を行います。

/**
 * 日本語コメント: デコード結果の日本語テキスト妥当性スコアを算出 (CJK誤判定防止用)
 * ひらがな・全角カタカナ・全角記号の出現を重視し、置換文字や制御文字を強く減点します。
 * @param {string} str - デコード済み文字列
 * @returns {number} 妥当性スコア
 */
function scoreJapaneseText(str) {
  if (!str) return 0;
  let score = 0;
  const len = Math.min(str.length, 20000); // 大規模ファイルでも高速判定できるよう先頭2万文字で評価

  for (let i = 0; i < len; i++) {
    const code = str.charCodeAt(i);
    if (code === 0xFFFD) {
      // 置換文字 (デコード失敗)
      score -= 100;
    } else if ((code < 0x20 && code !== 0x09 && code !== 0x0A && code !== 0x0D) || (code >= 0x7F && code <= 0x9F)) {
      // 不自然な制御文字
      score -= 50;
    } else if (code >= 0x3040 && code <= 0x309F) {
      // ひらがな
      score += 4;
    } else if (code >= 0x30A0 && code <= 0x30FF) {
      // 全角カタカナ
      score += 3;
    } else if ((code >= 0x3000 && code <= 0x303F) || (code >= 0xFF01 && code <= 0xFF5E)) {
      // 全角句読点・括弧・全角英数記号
      score += 3;
    } else if (code >= 0x4E00 && code <= 0x9FFF) {
      // CJK統合漢字
      score += 1;
    } else if (code >= 0xFF61 && code <= 0xFF9F) {
      // 半角カタカナ（誤判定バイト列で頻出するため微減点）
      score -= 1;
    } else if (code >= 0xAC00 && code <= 0xD7AF) {
      // ハングル等（Shift_JISをUTF-8誤認した際に出やすい領域）
      score -= 2;
    }
  }
  return score;
}

/**
 * 日本語コメント: 指定エンコーディングで厳密デコードを試行（失敗時は null）
 */
function tryDecodeStrict(uint8, encodingLabel) {
  try {
    const decoder = new TextDecoder(encodingLabel, { fatal: true });
    return decoder.decode(uint8);
  } catch {
    return null;
  }
}

/**
 * 日本語コメント: UI表示用の文字コードラベルを正規化
 * @param {string} enc - 内部エンコーディング名
 * @returns {string} 表示用ラベル
 */
export function formatEncodingDisplayName(enc) {
  switch ((enc || '').toLowerCase()) {
    case 'shift_jis':
    case 'windows-31j':
    case 'sjis':
      return 'Shift_JIS';
    case 'euc-jp':
      return 'EUC-JP';
    case 'utf-16le':
      return 'UTF-16 LE';
    case 'utf-16be':
      return 'UTF-16 BE';
    case 'utf-8':
    default:
      return 'UTF-8';
  }
}

/**
 * 日本語コメント: ArrayBuffer から文字コードを自動認識（または手動指定）して UTF-8 文字列へデコード
 * @param {ArrayBuffer|Uint8Array} buffer - ファイルのバイナリデータ
 * @param {string} [forcedEncoding='auto'] - 'auto' | 'utf-8' | 'shift_jis' | 'euc-jp' | 'utf-16le' | 'utf-16be'
 * @returns {{ text: string, encoding: string, confidence: 'bom'|'auto'|'manual', isAsciiOnly: boolean }}
 */
export function decodeTextBuffer(buffer, forcedEncoding = 'auto') {
  const uint8 = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer || 0);

  // 1. 手動指定時
  const forced = (forcedEncoding || 'auto').toLowerCase();
  if (forced !== 'auto') {
    const decoderLabel = (forced === 'shift_jis' || forced === 'sjis') ? 'windows-31j' : forced;
    const text = new TextDecoder(decoderLabel, { fatal: false }).decode(uint8).replace(/^\uFEFF/, '');
    return {
      text,
      encoding: (forced === 'sjis' || forced === 'windows-31j') ? 'shift_jis' : forced,
      confidence: 'manual',
      isAsciiOnly: false,
    };
  }

  // 2. BOM 判定
  if (uint8.length >= 3 && uint8[0] === 0xEF && uint8[1] === 0xBB && uint8[2] === 0xBF) {
    const text = new TextDecoder('utf-8', { fatal: false }).decode(uint8.subarray(3));
    return { text, encoding: 'utf-8', confidence: 'bom', isAsciiOnly: false };
  }
  if (uint8.length >= 2 && uint8[0] === 0xFF && uint8[1] === 0xFE) {
    const text = new TextDecoder('utf-16le', { fatal: false }).decode(uint8.subarray(2));
    return { text, encoding: 'utf-16le', confidence: 'bom', isAsciiOnly: false };
  }
  if (uint8.length >= 2 && uint8[0] === 0xFE && uint8[1] === 0xFF) {
    const text = new TextDecoder('utf-16be', { fatal: false }).decode(uint8.subarray(2));
    return { text, encoding: 'utf-16be', confidence: 'bom', isAsciiOnly: false };
  }

  // 3. ASCII のみかどうかの高速チェック
  let isAsciiOnly = true;
  for (let i = 0; i < uint8.length; i++) {
    if (uint8[i] >= 0x80) {
      isAsciiOnly = false;
      break;
    }
  }
  if (isAsciiOnly) {
    const text = new TextDecoder('utf-8').decode(uint8);
    return { text, encoding: 'utf-8', confidence: 'auto', isAsciiOnly: true };
  }

  // 4. 厳密 UTF-8 / Shift_JIS (windows-31j) / EUC-JP の比較判定
  const utf8Text = tryDecodeStrict(uint8, 'utf-8');
  const sjisText = tryDecodeStrict(uint8, 'windows-31j');
  const eucText = tryDecodeStrict(uint8, 'euc-jp');

  if (utf8Text !== null) {
    // 日本語コメント: Shift_JIS バイト列が偶然有効な UTF-8 になる CJK 誤判定を防ぐため、妥当性スコアを比較
    const utf8Score = scoreJapaneseText(utf8Text);
    if (sjisText !== null) {
      const sjisScore = scoreJapaneseText(sjisText);
      if (sjisScore > utf8Score * 1.5 + 10) {
        return { text: sjisText, encoding: 'shift_jis', confidence: 'auto', isAsciiOnly: false };
      }
    }
    return { text: utf8Text, encoding: 'utf-8', confidence: 'auto', isAsciiOnly: false };
  }

  // UTF-8 として不正な場合は Shift_JIS と EUC-JP の妥当性スコアを比較
  if (sjisText !== null && eucText !== null) {
    const sjisScore = scoreJapaneseText(sjisText);
    const eucScore = scoreJapaneseText(eucText);
    if (eucScore > sjisScore + 5) {
      return { text: eucText, encoding: 'euc-jp', confidence: 'auto', isAsciiOnly: false };
    }
    return { text: sjisText, encoding: 'shift_jis', confidence: 'auto', isAsciiOnly: false };
  }

  if (sjisText !== null) {
    return { text: sjisText, encoding: 'shift_jis', confidence: 'auto', isAsciiOnly: false };
  }
  if (eucText !== null) {
    return { text: eucText, encoding: 'euc-jp', confidence: 'auto', isAsciiOnly: false };
  }

  // フォールバック: windows-31j (非fatal) と utf-8 (非fatal) のスコアが高い方を返す
  const fallbackSjis = new TextDecoder('windows-31j', { fatal: false }).decode(uint8);
  const fallbackUtf8 = new TextDecoder('utf-8', { fatal: false }).decode(uint8);
  if (scoreJapaneseText(fallbackSjis) > scoreJapaneseText(fallbackUtf8)) {
    return { text: fallbackSjis, encoding: 'shift_jis', confidence: 'auto', isAsciiOnly: false };
  }
  return { text: fallbackUtf8, encoding: 'utf-8', confidence: 'auto', isAsciiOnly: false };
}
