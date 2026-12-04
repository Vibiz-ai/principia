/*
 * CLI-FIRST.md §3.3: which process is on the other end of a connected unix socket (macOS). peer(fd) -> { pid, uid }
 * or null. LOCAL_PEERPID gives the pid, getpeereid the uid. N-API only (ABI-stable: the same binary loads in Node and
 * in Electron).
 */
#include <node_api.h>
#include <sys/socket.h>
#include <sys/types.h>
#include <sys/un.h>
#include <unistd.h>

static napi_value null_value(napi_env env) {
  napi_value n;
  napi_get_null(env, &n);
  return n;
}

static napi_value Peer(napi_env env, napi_callback_info info) {
  size_t argc = 1;
  napi_value argv[1];
  if (napi_get_cb_info(env, info, &argc, argv, NULL, NULL) != napi_ok || argc < 1) return null_value(env);
  int32_t fd = -1;
  if (napi_get_value_int32(env, argv[0], &fd) != napi_ok || fd < 0) return null_value(env);
#ifdef LOCAL_PEERPID
  pid_t pid = 0;
  socklen_t len = sizeof(pid);
  if (getsockopt(fd, SOL_LOCAL, LOCAL_PEERPID, &pid, &len) != 0) return null_value(env);
#else
  pid_t pid = 0;
#endif
  uid_t uid = 0;
  gid_t gid = 0;
  if (getpeereid(fd, &uid, &gid) != 0) return null_value(env);
  napi_value obj, vpid, vuid;
  napi_create_object(env, &obj);
  napi_create_int32(env, (int32_t)pid, &vpid);
  napi_create_uint32(env, (uint32_t)uid, &vuid);
  napi_set_named_property(env, obj, "pid", vpid);
  napi_set_named_property(env, obj, "uid", vuid);
  return obj;
}

NAPI_MODULE_INIT() {
  napi_value fn;
  napi_create_function(env, "peer", NAPI_AUTO_LENGTH, Peer, NULL, &fn);
  napi_set_named_property(env, exports, "peer", fn);
  return exports;
}
