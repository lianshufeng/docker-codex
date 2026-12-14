const kinds = {
  image: 'jpg jpeg png gif webp bmp avif svg ico',
  video: 'mp4 m4v webm mov ogv',
  audio: 'mp3 wav ogg oga flac m4a aac opus',
  pdf: 'pdf', html: 'html htm', markdown: 'md markdown', table: 'csv tsv',
  text: 'txt log rst conf env properties srt vtt',
  code: 'json jsonl yaml yml toml xml ini js jsx mjs cjs ts tsx css scss less py java c cpp h hpp cs go rs php rb sql sh bash ps1 vue swift kt lua r dart bat diff'
};

export function previewKind(name) {
  const lower = name.toLowerCase();
  if (['makefile', 'dockerfile', 'readme', 'license', '.gitignore'].includes(lower)) return 'text';
  const ext = lower.split('.').pop();
  if (!lower.includes('.') || !ext) return 'unknown';
  return Object.keys(kinds).find(key => kinds[key].split(' ').includes(ext)) || 'unknown';
}
