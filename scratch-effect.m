#import <AppKit/AppKit.h>
#include <node_api.h>

// Electron owns this view. Only change its appearance, never window focus.
@protocol ScratchEffectWindow
- (NSVisualEffectView *)vibrantView;
@end

static napi_value keepActive(napi_env env, napi_callback_info info) {
    size_t argc = 1, len = 0;
    napi_value arg, result;
    char hex[2 * sizeof(uintptr_t) + 1] = {0};
    bool active = false;
    if (NSThread.isMainThread &&
        napi_get_cb_info(env, info, &argc, &arg, NULL, NULL) == napi_ok && argc == 1 &&
        napi_get_value_string_utf8(env, arg, hex, sizeof(hex), &len) == napi_ok &&
        len == sizeof(hex) - 1) {
        // Compare with live window handles. Never dereference caller input.
        uintptr_t handle = strtoull(hex, NULL, 16);
        for (NSWindow *window in NSApp.windows) {
            if (!handle || (uintptr_t)(__bridge void *)window.contentView != handle) continue;
            if (![window respondsToSelector:@selector(vibrantView)]) break;
            NSVisualEffectView *effect = [(id<ScratchEffectWindow>)window vibrantView];
            if ([effect isKindOfClass:NSVisualEffectView.class] && effect.window == window &&
                effect.material == NSVisualEffectMaterialSidebar) {
                effect.state = NSVisualEffectStateActive;
                active = effect.state == NSVisualEffectStateActive;
            }
            break;
        }
    }
    napi_get_boolean(env, active, &result);
    return result;
}

static napi_value init(napi_env env, napi_value exports) {
    napi_value fn;
    napi_create_function(env, "keepActive", NAPI_AUTO_LENGTH, keepActive, NULL, &fn);
    napi_set_named_property(env, exports, "keepActive", fn);
    return exports;
}
NAPI_MODULE(scratch_effect, init)
