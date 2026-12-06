using System;
using System.IO;
using System.Runtime.InteropServices;

namespace TraceCode {
    // The Windows Shell owns the Explorer window, its address bar, search, keyboard and DPI behavior.
    public static class ProjectFolderDialog {
        [ComImport, Guid("42F85136-DB7E-439C-85F1-E4075D135FC8"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
        private interface IFileDialog {
            [PreserveSig] int Show(IntPtr owner);
            void SetFileTypes(uint count, IntPtr specs);
            void SetFileTypeIndex(uint index);
            void GetFileTypeIndex(out uint index);
            void Advise(IntPtr events, out uint cookie);
            void Unadvise(uint cookie);
            void SetOptions(uint options);
            void GetOptions(out uint options);
            void SetDefaultFolder(IShellItem item);
            void SetFolder(IShellItem item);
            void GetFolder(out IShellItem item);
            void GetCurrentSelection(out IShellItem item);
            void SetFileName([MarshalAs(UnmanagedType.LPWStr)] string name);
            void GetFileName(out IntPtr name);
            void SetTitle([MarshalAs(UnmanagedType.LPWStr)] string title);
            void SetOkButtonLabel([MarshalAs(UnmanagedType.LPWStr)] string label);
            void SetFileNameLabel([MarshalAs(UnmanagedType.LPWStr)] string label);
            void GetResult(out IShellItem item);
            void AddPlace(IShellItem item, int placement);
            void SetDefaultExtension([MarshalAs(UnmanagedType.LPWStr)] string extension);
            void Close(int result);
            void SetClientGuid(ref Guid id);
            void ClearClientData();
        }
        [ComImport, Guid("43826D1E-E718-42EE-BC55-A1E261C37BFE"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
        private interface IShellItem {
            void BindToHandler(IntPtr context, ref Guid handler, ref Guid iid, out IntPtr result);
            void GetParent(out IShellItem item);
            void GetDisplayName(uint format, out IntPtr name);
        }
        [DllImport("shell32.dll", CharSet = CharSet.Unicode, PreserveSig = false)]
        private static extern void SHCreateItemFromParsingName(string name, IntPtr context, ref Guid iid, out IShellItem item);

        public static string Choose(string initial, IntPtr owner) {
            var cls = Type.GetTypeFromCLSID(new Guid("DC1C5A9C-E88A-4DDE-A5A1-60F82A20AEF7"), true);
            var dialog = (IFileDialog)Activator.CreateInstance(cls);
            IShellItem start = null, result = null;
            IntPtr name = IntPtr.Zero;
            // Disposable desktop smoke tests get their own Shell state and leave no recent folders.
            bool isolated = Environment.GetEnvironmentVariable("TRACECODE_PICKER_TEST") == "modern";
            bool clearIsolatedState = false;
            try {
                uint options;
                dialog.GetOptions(out options);
                const uint pickFolders = 0x20, forceFileSystem = 0x40, pathMustExist = 0x800;
                const uint dontAddToRecent = 0x02000000;
                if (isolated) options |= dontAddToRecent;
                dialog.SetOptions(options | pickFolders | forceFileSystem | pathMustExist);
                var client = isolated ? Guid.NewGuid() : new Guid("9E593198-C109-42AA-B158-7B0356C982E2");
                dialog.SetClientGuid(ref client);
                clearIsolatedState = isolated;
                dialog.SetTitle("Open a project in TraceCode");
                dialog.SetOkButtonLabel("Open project");
                if (!String.IsNullOrEmpty(initial) && Directory.Exists(initial)) {
                    var iid = typeof(IShellItem).GUID;
                    SHCreateItemFromParsingName(initial, IntPtr.Zero, ref iid, out start);
                    dialog.SetFolder(start);
                }
                var hr = dialog.Show(owner);
                if (hr == unchecked((int)0x800704C7)) return null;
                Marshal.ThrowExceptionForHR(hr);
                dialog.GetResult(out result);
                result.GetDisplayName(0x80058000, out name);
                return Marshal.PtrToStringUni(name);
            } finally {
                if (clearIsolatedState) {
                    try { dialog.ClearClientData(); } catch (COMException) { }
                }
                if (name != IntPtr.Zero) Marshal.FreeCoTaskMem(name);
                if (result != null) Marshal.ReleaseComObject(result);
                if (start != null) Marshal.ReleaseComObject(start);
                Marshal.ReleaseComObject(dialog);
            }
        }
    }
}
