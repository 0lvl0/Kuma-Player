export type VoiceComicEdition = "translated" | "original";

// 缩写必须是独立标签；Unicode 字母/数字边界可排除 jpg、jpeg、CHNvoice 等名称。
const translatedToken = /(?<![\p{L}\p{N}])(?:CHN|ZH|CN)(?![\p{L}\p{N}])/iu;
const translatedMarker = /汉化|漢化|(?:中国|中國|中文)翻[译訳譯]/u;

/** 明确汉化标记优先；其余按约定归为日文原版，不检查字幕或音轨。 */
export function voiceComicEditionFromPath(relativePath: string): VoiceComicEdition {
  const labels = relativePath.normalize("NFKC")
    // 语言描述和否定词本身不是漫画版本标签；其他路径层的明确标签仍然保留。
    .replace(/(?:日文|日语|日語|日本語|中文|汉语|漢語)(?:字幕|配音|音轨|音軌|语音|語音|音频|音頻)/gu, "")
    .replace(/(?:未|无|無|非|不)(?:汉化|漢化)/gu, "");
  return translatedMarker.test(labels) || translatedToken.test(labels) ? "translated" : "original";
}
