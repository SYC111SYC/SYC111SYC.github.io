/* 预览空间本地存储隔离；登录会话仍与主站共享。 */
(function () {
    "use strict";

    var PREFIX = "catball_preview_";
    var SHARED_KEYS = {
        "catball_account_session_v1": true
    };

    function shouldIsolate(key) {
        return typeof key === "string" &&
            key.indexOf(PREFIX) !== 0 &&
            SHARED_KEYS[key] !== true;
    }

    function mapKey(key) {
        return shouldIsolate(key) ? PREFIX + key : key;
    }

    function mapStorageKey(storage, key) {
        return storage === window.localStorage || storage === window.sessionStorage ? mapKey(key) : key;
    }

    var nativeGetItem = Storage.prototype.getItem;
    var nativeSetItem = Storage.prototype.setItem;
    var nativeRemoveItem = Storage.prototype.removeItem;
    var nativeKey = Storage.prototype.key;

    Storage.prototype.getItem = function (key) {
        return nativeGetItem.call(this, mapStorageKey(this, key));
    };

    Storage.prototype.setItem = function (key, value) {
        return nativeSetItem.call(this, mapStorageKey(this, key), value);
    };

    Storage.prototype.removeItem = function (key) {
        return nativeRemoveItem.call(this, mapStorageKey(this, key));
    };

    Storage.prototype.key = function (index) {
        var key = nativeKey.call(this, index);
        if (typeof key !== "string" || key.indexOf(PREFIX) !== 0) return key;
        var originalKey = key.slice(PREFIX.length);
        return shouldIsolate(originalKey) ? originalKey : key;
    };

    Storage.prototype.clear = function () {
        for (var i = this.length - 1; i >= 0; i -= 1) {
            var key = nativeKey.call(this, i);
            if (typeof key === "string" && key.indexOf(PREFIX) === 0) {
                nativeRemoveItem.call(this, key);
            }
        }
    };

    window.addEventListener("storage", function (event) {
        if (!event.key || event.key.indexOf(PREFIX) !== 0) return;
        var originalKey = event.key.slice(PREFIX.length);
        if (!shouldIsolate(originalKey)) return;
        try {
            window.dispatchEvent(new StorageEvent("storage", {
                key: originalKey,
                oldValue: event.oldValue,
                newValue: event.newValue,
                url: event.url,
                storageArea: window.localStorage
            }));
        } catch (error) { /* 老浏览器不支持 StorageEvent 构造器时忽略 */ }
    });

    window.CatballPreviewStorage = {
        prefix: PREFIX,
        mapKey: mapKey,
        shouldIsolate: shouldIsolate
    };
})();
