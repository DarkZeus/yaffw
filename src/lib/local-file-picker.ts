export type LocalFileHandle = FileSystemFileHandle & {
	queryPermission(options: { mode: "read" }): Promise<PermissionState>;
	requestPermission(options: { mode: "read" }): Promise<PermissionState>;
};

type PickerOptions = {
	multiple?: boolean;
	types?: { description: string; accept: Record<string, string[]> }[];
};
type PickerWindow = Window & {
	showDirectoryPicker?: (options: {
		mode: "read";
	}) => Promise<FileSystemDirectoryHandle>;
	showOpenFilePicker?: (options: PickerOptions) => Promise<LocalFileHandle[]>;
};

const handles = new WeakMap<File, Promise<LocalFileHandle | undefined>>();

export function localFileHandle(file: File) {
	return handles.get(file);
}

export function attachLocalFileHandle(file: File, handle: LocalFileHandle) {
	handles.set(file, Promise.resolve(handle));
}

export function rememberDroppedFileHandle(
	file: File,
	item: DataTransferItem | undefined,
) {
	const entry = item as
		| (DataTransferItem & {
				getAsFileSystemHandle?: () => Promise<FileSystemHandle | null>;
		  })
		| undefined;
	const pending = entry?.getAsFileSystemHandle?.();
	if (pending)
		handles.set(
			file,
			pending
				.then((handle) =>
					handle?.kind === "file" ? (handle as LocalFileHandle) : undefined,
				)
				.catch(() => undefined),
		);
}

/** Returns undefined when callers should use their regular file input. */
export function pickLocalFiles(options: PickerOptions = {}) {
	const host = window as PickerWindow;
	if (!host.showOpenFilePicker) return undefined;
	return host
		.showOpenFilePicker(options)
		.then((handles) =>
			Promise.all(
				handles.map(async (handle) => {
					const file = await handle.getFile();
					attachLocalFileHandle(file, handle);
					return file;
				}),
			),
		)
		.catch((error: unknown) => {
			if (error instanceof DOMException) {
				if (error.name === "AbortError") return [];
				if (
					error.name === "SecurityError" ||
					error.name === "NotSupportedError"
				)
					return undefined;
			}
			throw error;
		});
}

export function supportsLocalDirectoryPicker() {
	return (
		typeof (window as PickerWindow).showDirectoryPicker === "function" ||
		"webkitdirectory" in HTMLInputElement.prototype
	);
}

/** Undefined selects the directory-input fallback. Null means the user cancelled. */
export function pickLocalDirectory() {
	const host = window as PickerWindow;
	return host.showDirectoryPicker?.({ mode: "read" }).then(
		(directory) => filesInDirectory(directory),
		(error: unknown) => {
			if (error instanceof DOMException) {
				if (error.name === "AbortError") return null;
				if (
					error.name === "SecurityError" ||
					error.name === "NotSupportedError"
				)
					return undefined;
			}
			throw error;
		},
	);
}

async function* filesInDirectory(
	directory: FileSystemDirectoryHandle,
): AsyncGenerator<File> {
	for await (const entry of directory.values()) {
		if (entry.kind === "directory") {
			try {
				yield* filesInDirectory(entry);
			} catch {
				// An inaccessible subfolder does not prevent matching the rest.
			}
		} else {
			const file = await entry.getFile().catch(() => undefined);
			if (!file) continue;
			if ("queryPermission" in entry && "requestPermission" in entry)
				attachLocalFileHandle(file, entry as LocalFileHandle);
			yield file;
		}
	}
}
