// Windows-only N-API helper for the Subagent Manager persistence path.
//
// It deliberately exposes only three operations:
//   writeTemporary(path, bytes) -> { ok, win32Error, identity }
//   replaceFile(target, temporary, backup) -> { ok, win32Error }
//   sameDacl(first, second) -> { ok, matches, win32Error }
//
// ReplaceFileW is called with dwReplaceFlags = 0. The ignore flags are never
// used because they can report success without preserving the target DACL.

#include <node_api.h>
#include <windows.h>
#include <aclapi.h>
#include <sddl.h>

#include <algorithm>
#include <cstring>
#include <string>
#include <vector>

namespace {

std::wstring Utf8ToWide(const char* value) {
  if (value == nullptr) return std::wstring();
  int length = MultiByteToWideChar(CP_UTF8, 0, value, -1, nullptr, 0);
  if (length <= 1) return std::wstring();
  std::wstring result(static_cast<size_t>(length - 1), L'\0');
  MultiByteToWideChar(CP_UTF8, 0, value, -1, result.data(), length);
  return result;
}

std::string GetStringArgument(napi_env env, napi_value value) {
  size_t length = 0;
  if (napi_get_value_string_utf8(env, value, nullptr, 0, &length) != napi_ok) return std::string();
  std::vector<char> buffer(length + 1, '\0');
  if (napi_get_value_string_utf8(env, value, buffer.data(), buffer.size(), &length) != napi_ok) return std::string();
  return std::string(buffer.data(), length);
}

napi_value MakeResult(napi_env env, bool ok, DWORD win32_error, const std::string& identity = std::string()) {
  napi_value result = nullptr;
  napi_create_object(env, &result);
  napi_value ok_value = nullptr;
  napi_get_boolean(env, ok, &ok_value);
  napi_set_named_property(env, result, "ok", ok_value);
  napi_value error_value = nullptr;
  napi_create_uint32(env, static_cast<uint32_t>(win32_error), &error_value);
  napi_set_named_property(env, result, "win32Error", error_value);
  if (ok && !identity.empty()) {
    napi_value identity_value = nullptr;
    napi_create_string_utf8(env, identity.c_str(), identity.size(), &identity_value);
    napi_set_named_property(env, result, "identity", identity_value);
  }
  return result;
}

napi_value MakeDaclResult(napi_env env, bool ok, bool matches, DWORD win32_error) {
  napi_value result = MakeResult(env, ok, win32_error);
  napi_value matches_value = nullptr;
  napi_get_boolean(env, matches, &matches_value);
  napi_set_named_property(env, result, "matches", matches_value);
  return result;
}

napi_value WriteTemporary(napi_env env, napi_callback_info info) {
  size_t argc = 2;
  napi_value args[2] = {nullptr, nullptr};
  if (napi_get_cb_info(env, info, &argc, args, nullptr, nullptr) != napi_ok || argc < 2) {
    napi_throw_type_error(env, nullptr, "writeTemporary expects (path, bytes)");
    return nullptr;
  }

  const std::string path = GetStringArgument(env, args[0]);
  void* data = nullptr;
  size_t length = 0;
  if (napi_get_buffer_info(env, args[1], &data, &length) != napi_ok) {
    napi_throw_type_error(env, nullptr, "writeTemporary expects a Buffer as its second argument");
    return nullptr;
  }

  const std::wstring wide_path = Utf8ToWide(path.c_str());
  if (wide_path.empty()) {
    napi_throw_type_error(env, nullptr, "writeTemporary path must not be empty");
    return nullptr;
  }

  // A protected DACL for System, Administrators, and the file owner. The
  // temporary file is protected before any configuration bytes are written.
  PSECURITY_DESCRIPTOR descriptor = nullptr;
  if (!ConvertStringSecurityDescriptorToSecurityDescriptorW(
          L"D:P(A;;FA;;;SY)(A;;FA;;;BA)(A;;FA;;;OW)", SDDL_REVISION_1, &descriptor, nullptr)) {
    return MakeResult(env, false, GetLastError());
  }

  SECURITY_ATTRIBUTES attributes{};
  attributes.nLength = sizeof(attributes);
  attributes.lpSecurityDescriptor = descriptor;
  attributes.bInheritHandle = FALSE;

  HANDLE handle = CreateFileW(wide_path.c_str(), GENERIC_WRITE, 0, &attributes, CREATE_NEW,
                              FILE_ATTRIBUTE_NORMAL, nullptr);
  LocalFree(descriptor);
  if (handle == INVALID_HANDLE_VALUE) {
    return MakeResult(env, false, GetLastError());
  }

  DWORD error = ERROR_SUCCESS;
  const auto* bytes = static_cast<const unsigned char*>(data);
  size_t written = 0;
  while (written < length) {
    const DWORD chunk = static_cast<DWORD>(std::min<size_t>(length - written, 0x7fffffff));
    DWORD chunk_written = 0;
    if (!WriteFile(handle, bytes + written, chunk, &chunk_written, nullptr)) {
      error = GetLastError();
      break;
    }
    if (chunk_written == 0) {
      error = ERROR_WRITE_FAULT;
      break;
    }
    written += chunk_written;
  }

  if (error == ERROR_SUCCESS && !FlushFileBuffers(handle)) error = GetLastError();
  std::string identity;
  if (error == ERROR_SUCCESS) {
    BY_HANDLE_FILE_INFORMATION file_info{};
    if (GetFileInformationByHandle(handle, &file_info)) {
      const ULONGLONG file_index =
          (static_cast<ULONGLONG>(file_info.nFileIndexHigh) << 32) | file_info.nFileIndexLow;
      identity = std::to_string(file_info.dwVolumeSerialNumber) + ":" + std::to_string(file_index);
    } else {
      error = GetLastError();
    }
  }
  if (!CloseHandle(handle) && error == ERROR_SUCCESS) error = GetLastError();

  if (error != ERROR_SUCCESS) {
    DeleteFileW(wide_path.c_str());
    return MakeResult(env, false, error);
  }
  return MakeResult(env, true, ERROR_SUCCESS, identity);
}

napi_value ReplaceFile(napi_env env, napi_callback_info info) {
  size_t argc = 3;
  napi_value args[3] = {nullptr, nullptr, nullptr};
  if (napi_get_cb_info(env, info, &argc, args, nullptr, nullptr) != napi_ok || argc < 3) {
    napi_throw_type_error(env, nullptr, "replaceFile expects (target, temporary, backup)");
    return nullptr;
  }

  const std::wstring target = Utf8ToWide(GetStringArgument(env, args[0]).c_str());
  const std::wstring temporary = Utf8ToWide(GetStringArgument(env, args[1]).c_str());
  const std::wstring backup = Utf8ToWide(GetStringArgument(env, args[2]).c_str());
  if (target.empty() || temporary.empty() || backup.empty()) {
    napi_throw_type_error(env, nullptr, "replaceFile paths must not be empty");
    return nullptr;
  }

  // dwReplaceFlags = 0: never REPLACEFILE_IGNORE_ACL_ERRORS or
  // REPLACEFILE_IGNORE_MERGE_ERRORS.
  if (!ReplaceFileW(target.c_str(), temporary.c_str(), backup.c_str(), 0, nullptr, nullptr)) {
    return MakeResult(env, false, GetLastError());
  }
  return MakeResult(env, true, ERROR_SUCCESS);
}

// Compares the access control entries themselves. The descriptor control flags
// (SE_DACL_AUTO_INHERITED, SE_DACL_PROTECTED) are deliberately ignored because
// ReplaceFileW may set the auto-inherited bit while producing the same set of
// entries; only a lost or added entry changes access.
bool DaclEntriesEqual(PACL first, PACL second) {
  if (first == nullptr || second == nullptr) return first == second;
  const WORD first_count = first->AceCount;
  if (first_count != second->AceCount) return false;
  for (WORD index = 0; index < first_count; ++index) {
    LPVOID first_ace = nullptr;
    LPVOID second_ace = nullptr;
    if (!GetAce(first, index, &first_ace) || !GetAce(second, index, &second_ace)) return false;
    const auto* first_header = static_cast<const ACE_HEADER*>(first_ace);
    const auto* second_header = static_cast<const ACE_HEADER*>(second_ace);
    if (first_header->AceSize != second_header->AceSize) return false;
    if (memcmp(first_ace, second_ace, first_header->AceSize) != 0) return false;
  }
  return true;
}

napi_value SameDacl(napi_env env, napi_callback_info info) {
  size_t argc = 2;
  napi_value args[2] = {nullptr, nullptr};
  if (napi_get_cb_info(env, info, &argc, args, nullptr, nullptr) != napi_ok || argc < 2) {
    napi_throw_type_error(env, nullptr, "sameDacl expects (first, second)");
    return nullptr;
  }

  const std::wstring first = Utf8ToWide(GetStringArgument(env, args[0]).c_str());
  const std::wstring second = Utf8ToWide(GetStringArgument(env, args[1]).c_str());
  if (first.empty() || second.empty()) {
    napi_throw_type_error(env, nullptr, "sameDacl paths must not be empty");
    return nullptr;
  }

  PSECURITY_DESCRIPTOR first_descriptor = nullptr;
  PSECURITY_DESCRIPTOR second_descriptor = nullptr;
  PACL first_dacl = nullptr;
  PACL second_dacl = nullptr;

  DWORD error = GetNamedSecurityInfoW(const_cast<LPWSTR>(first.c_str()), SE_FILE_OBJECT, DACL_SECURITY_INFORMATION,
                                      nullptr, nullptr, &first_dacl, nullptr, &first_descriptor);
  if (error != ERROR_SUCCESS) return MakeDaclResult(env, false, false, error);

  error = GetNamedSecurityInfoW(const_cast<LPWSTR>(second.c_str()), SE_FILE_OBJECT, DACL_SECURITY_INFORMATION,
                                nullptr, nullptr, &second_dacl, nullptr, &second_descriptor);
  if (error != ERROR_SUCCESS) {
    LocalFree(first_descriptor);
    return MakeDaclResult(env, false, false, error);
  }

  const bool matches = DaclEntriesEqual(first_dacl, second_dacl);
  LocalFree(first_descriptor);
  LocalFree(second_descriptor);
  return MakeDaclResult(env, true, matches, ERROR_SUCCESS);
}

napi_value Init(napi_env env, napi_value exports) {
  napi_property_descriptor properties[] = {
      {"writeTemporary", nullptr, WriteTemporary, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"replaceFile", nullptr, ReplaceFile, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"sameDacl", nullptr, SameDacl, nullptr, nullptr, nullptr, napi_default, nullptr},
  };
  napi_define_properties(env, exports, sizeof(properties) / sizeof(properties[0]), properties);
  return exports;
}

}  // namespace

NAPI_MODULE(NODE_GYP_MODULE_NAME, Init)
