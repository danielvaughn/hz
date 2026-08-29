import { generateManifest } from 'material-icon-theme';

const manifest = generateManifest();
const fileNames = normalizeAssociations(manifest.fileNames);
const fileExtensions = normalizeAssociations(manifest.fileExtensions);

function normalizeAssociations(associations: Record<string, string> | undefined): Record<string, string> {
	return Object.fromEntries(Object.entries(associations ?? {}).map(([key, value]) => [key.toLowerCase(), value]));
}

function iconNameFor(path: string): string {
	const fileName = path.split(/[\\/]/).at(-1)?.toLowerCase() ?? path.toLowerCase();
	const namedIcon = fileNames[fileName];
	if (namedIcon) return namedIcon;

	for (let dot = fileName.indexOf('.'); dot >= 0; dot = fileName.indexOf('.', dot + 1)) {
		const extensionIcon = fileExtensions[fileName.slice(dot + 1)];
		if (extensionIcon) return extensionIcon;
	}

	return manifest.file ?? 'file';
}

export function fileTypeIconUrl(path: string): string | null {
	if (path.toLowerCase().endsWith('.hz')) return null;
	const definition = manifest.iconDefinitions?.[iconNameFor(path)];
	const iconFile = definition?.iconPath.split('/').at(-1) ?? 'file.svg';
	return `${import.meta.env.BASE_URL}${iconFile}`;
}
