// Electron exports Node-API and libuv from the running executable, whose name
// changes when packaged. Resolve the delay import without loading another Node.
#include <windows.h>
#include <delayimp.h>
#include <cstring>

static FARPROC WINAPI nodeHost(unsigned event, PDelayLoadInfo info) {
    if (event != dliNotePreLoadLibrary || _stricmp(info->szDll, "node.exe") != 0)
        return nullptr;
    HMODULE host = GetModuleHandleW(L"libnode.dll");
    return reinterpret_cast<FARPROC>(host ? host : GetModuleHandleW(nullptr));
}

decltype(__pfnDliNotifyHook2) __pfnDliNotifyHook2 = nodeHost;
