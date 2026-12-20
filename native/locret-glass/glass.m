// The system's glass panel (NSGlassEffectView, macOS 26+) behind the page's sidebar, for the macOS
// appearance. Electron has no API for it, and it has to be a view inside the app's own window, so this
// is the one piece of native code that runs in the main process. It takes numbers and the window's own
// handle, and reads and stores nothing.
#import <AppKit/AppKit.h>

// Node-API, declared by hand: its ABI is fixed, and the app is built without Node's headers.
typedef struct napi_env__ *napi_env;
typedef struct napi_value__ *napi_value;
typedef struct napi_callback_info__ *napi_callback_info;
typedef enum { napi_ok } napi_status;
typedef napi_value (*napi_callback)(napi_env env, napi_callback_info info);
napi_status napi_create_function(napi_env env, const char *utf8name, size_t length, napi_callback cb, void *data, napi_value *result);
napi_status napi_set_named_property(napi_env env, napi_value object, const char *utf8name, napi_value value);
napi_status napi_get_cb_info(napi_env env, napi_callback_info cbinfo, size_t *argc, napi_value *argv, napi_value *this_arg, void **data);
napi_status napi_get_buffer_info(napi_env env, napi_value value, void **data, size_t *length);
napi_status napi_get_value_double(napi_env env, napi_value value, double *result);
napi_status napi_get_boolean(napi_env env, bool value, napi_value *result);

static NSString *const kIdentifier = @"app.locret.desktop.sidebar-glass";

static napi_value boolean(napi_env env, bool value) {
  napi_value result = NULL;
  napi_get_boolean(env, value, &result);
  return result;
}

// BrowserWindow.getNativeWindowHandle() is a buffer holding the content view's pointer.
static NSView *contentView(napi_env env, napi_value handle) {
  void *data = NULL;
  size_t length = 0;
  if (napi_get_buffer_info(env, handle, &data, &length) != napi_ok || length != sizeof(void *)) return nil;
  NSView *view = (__bridge NSView *)(*(void **)data);
  return [view isKindOfClass:[NSView class]] ? view : nil;
}

static NSView *panel(NSView *content) {
  for (NSView *sub in content.subviews) {
    if ([sub.identifier isEqualToString:kIdentifier]) return sub;
  }
  return nil;
}

static napi_value available(napi_env env, __unused napi_callback_info info) {
  return boolean(env, NSClassFromString(@"NSGlassEffectView") != nil);
}

// show(handle, x, y, width, radius): a panel at (x, y) from the window's top left, as far from the
// bottom as from the top, under everything else in the window. False where the system has no glass.
static napi_value show(napi_env env, napi_callback_info info) {
  size_t argc = 5;
  napi_value argv[5];
  double x, y, width, radius;
  if (napi_get_cb_info(env, info, &argc, argv, NULL, NULL) != napi_ok || argc != 5) return boolean(env, false);
  if (napi_get_value_double(env, argv[1], &x) != napi_ok || napi_get_value_double(env, argv[2], &y) != napi_ok ||
      napi_get_value_double(env, argv[3], &width) != napi_ok || napi_get_value_double(env, argv[4], &radius) != napi_ok) {
    return boolean(env, false);
  }
  NSView *content = contentView(env, argv[0]);
  Class glass = NSClassFromString(@"NSGlassEffectView");
  if (!content || !glass) return boolean(env, false);

  // The y axis runs the same way for either orientation, since the margins above and below are equal.
  NSRect frame = NSMakeRect(x, y, width, MAX(content.bounds.size.height - 2 * y, 0));
  NSView *view = panel(content);
  if (!view) {
    view = [[glass alloc] initWithFrame:frame];
    view.identifier = kIdentifier;
    view.autoresizingMask = NSViewHeightSizable | NSViewMaxXMargin;
    [content addSubview:view positioned:NSWindowBelow relativeTo:nil];
  }
  view.frame = frame;
  @try {
    [view setValue:@(radius) forKey:@"cornerRadius"];
  } @catch (NSException *exception) {
    [view removeFromSuperview];
    return boolean(env, false);
  }
  return boolean(env, true);
}

static napi_value hide(napi_env env, napi_callback_info info) {
  size_t argc = 1;
  napi_value argv[1];
  if (napi_get_cb_info(env, info, &argc, argv, NULL, NULL) != napi_ok || argc != 1) return boolean(env, false);
  [panel(contentView(env, argv[0])) removeFromSuperview];
  return boolean(env, true);
}

__attribute__((visibility("default"))) napi_value napi_register_module_v1(napi_env env, napi_value exports) {
  const struct { const char *name; napi_callback fn; } functions[] = {{"available", available}, {"show", show}, {"hide", hide}};
  for (size_t i = 0; i < sizeof(functions) / sizeof(functions[0]); i++) {
    napi_value fn = NULL;
    if (napi_create_function(env, functions[i].name, strlen(functions[i].name), functions[i].fn, NULL, &fn) != napi_ok) return NULL;
    if (napi_set_named_property(env, exports, functions[i].name, fn) != napi_ok) return NULL;
  }
  return exports;
}
