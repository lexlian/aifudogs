/*
 * The N-API acceleration for the SSE scanner.
 *
 * The scanner's hot loop is finding line boundaries in a byte chunk. This
 * binding returns the indices of every `\n`; the JavaScript state machine
 * still owns the SSE grammar, so the two implementations cannot drift in
 * meaning — only in speed. The equivalence suite compares them byte for byte.
 */

#include <node_api.h>
#include <stddef.h>

/** Return a uint32 array of every LF position in the given Buffer. */
static napi_value FindNewlines(napi_env env, napi_callback_info info) {
  size_t argc = 1;
  napi_value argv[1];
  napi_status status = napi_get_cb_info(env, info, &argc, argv, NULL, NULL);
  if (status != napi_ok || argc < 1) {
    napi_throw_type_error(env, NULL, "findNewlines expects one Buffer argument");
    return NULL;
  }

  bool is_buffer = false;
  napi_is_buffer(env, argv[0], &is_buffer);
  if (!is_buffer) {
    napi_throw_type_error(env, NULL, "findNewlines expects a Buffer");
    return NULL;
  }

  void *data = NULL;
  size_t length = 0;
  if (napi_get_buffer_info(env, argv[0], &data, &length) != napi_ok) {
    napi_throw_error(env, NULL, "findNewlines could not read the Buffer");
    return NULL;
  }

  const unsigned char *bytes = (const unsigned char *)data;
  size_t count = 0;
  for (size_t i = 0; i < length; i++) {
    if (bytes[i] == 0x0a) count++;
  }

  napi_value result;
  if (napi_create_array_with_length(env, count, &result) != napi_ok) {
    napi_throw_error(env, NULL, "findNewlines could not allocate the result");
    return NULL;
  }

  size_t slot = 0;
  for (size_t i = 0; i < length; i++) {
    if (bytes[i] != 0x0a) continue;
    napi_value index;
    if (napi_create_uint32(env, (uint32_t)i, &index) != napi_ok
        || napi_set_element(env, result, slot++, index) != napi_ok) {
      napi_throw_error(env, NULL, "findNewlines could not populate the result");
      return NULL;
    }
  }
  return result;
}

/** Register the module's exports. */
static napi_value Init(napi_env env, napi_value exports) {
  napi_value fn;
  if (napi_create_function(env, "findNewlines", NAPI_AUTO_LENGTH, FindNewlines, NULL, &fn) != napi_ok
      || napi_set_named_property(env, exports, "findNewlines", fn) != napi_ok) {
    napi_throw_error(env, NULL, "the SSE native module could not register findNewlines");
    return NULL;
  }
  return exports;
}

NAPI_MODULE(NODE_GYP_MODULE_NAME, Init)
