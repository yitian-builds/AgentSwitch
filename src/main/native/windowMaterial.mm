#import <AppKit/AppKit.h>
#import <objc/runtime.h>
#include <node_api.h>
#include <cstring>

static char glassKey;

#if __has_include(<AppKit/NSGlassEffectView.h>)
@interface AgentSwitchGlassView : NSGlassEffectView
@end

@implementation AgentSwitchGlassView
- (NSView *)hitTest:(NSPoint)point {
  return nil;
}
@end
#endif

static bool updateGlass(void *handle, bool enabled) {
#if __has_include(<AppKit/NSGlassEffectView.h>)
  if (@available(macOS 26.0, *)) {
    // Check ownership before interpreting the handle. Electron supplies an AppKit content view.
    NSView *content = nil;
    for (NSWindow *window in NSApp.windows) {
      if ((__bridge void *)window.contentView == handle) {
        content = window.contentView;
        break;
      }
    }
    if (!content) return false;

    AgentSwitchGlassView *glass = objc_getAssociatedObject(content, &glassKey);
    if (!enabled) {
      [glass removeFromSuperview];
      objc_setAssociatedObject(content, &glassKey, nil, OBJC_ASSOCIATION_RETAIN_NONATOMIC);
      return true;
    }
    if (!glass) {
      glass = [[AgentSwitchGlassView alloc] initWithFrame:content.bounds];
      glass.autoresizingMask = NSViewWidthSizable | NSViewHeightSizable;
      glass.cornerRadius = 0;
      glass.contentView = [[NSView alloc] initWithFrame:glass.bounds];
      [content addSubview:glass positioned:NSWindowBelow relativeTo:nil];
      objc_setAssociatedObject(content, &glassKey, glass, OBJC_ASSOCIATION_RETAIN_NONATOMIC);
    }
    return true;
  }
#endif
  return false;
}

static napi_value setGlass(napi_env env, napi_callback_info info) {
  size_t count = 2;
  napi_value argv[2];
  void *bytes = nullptr;
  size_t length = 0;
  bool enabled = false;
  void *handle = nullptr;
  bool applied = false;
  if (napi_get_cb_info(env, info, &count, argv, nullptr, nullptr) == napi_ok && count == 2 &&
      napi_get_buffer_info(env, argv[0], &bytes, &length) == napi_ok && length == sizeof(handle) &&
      napi_get_value_bool(env, argv[1], &enabled) == napi_ok && [NSThread isMainThread]) {
    std::memcpy(&handle, bytes, sizeof(handle));
    applied = handle && updateGlass(handle, enabled);
  }
  napi_value result;
  napi_get_boolean(env, applied, &result);
  return result;
}

NAPI_MODULE_INIT() {
  napi_value callback;
  napi_create_function(env, "setGlass", NAPI_AUTO_LENGTH, setGlass, nullptr, &callback);
  napi_set_named_property(env, exports, "setGlass", callback);
  return exports;
}
