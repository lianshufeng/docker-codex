import { File, FileCode, FileImage, FileMusic, FileText, FileVideo, Globe, Sheet } from 'lucide-react';
import { previewKind } from '../../preview.mjs';

const icons = { unknown: File, image: FileImage, video: FileVideo, audio: FileMusic, html: Globe,
  markdown: FileText, text: FileText, pdf: FileText, table: Sheet, code: FileCode };

export function FileIcon({name}: {name: string}) {
  const Icon = icons[previewKind(name)];
  return <Icon size={17} aria-hidden="true"/>;
}
