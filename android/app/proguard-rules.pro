# UniFFI + JNA native FFI bridge (jna AAR ships no consumer rules)
-keep class com.sun.jna.** { *; }
-keep class * implements com.sun.jna.** { *; }
-keep class * extends com.sun.jna.Structure { *; }
-keep class * extends com.sun.jna.Callback { *; }
-keep class to.iris.market.core.** { *; }
-dontwarn java.awt.**
-dontwarn java.beans.**
-dontwarn javax.swing.**

# WebView JavaScript bridges
-keepattributes JavascriptInterface
-keepclassmembers class * {
    @android.webkit.JavascriptInterface <methods>;
}

# LiteRT-LM JNI classes and native callbacks (AAR ships no consumer rules)
-keep class com.google.ai.edge.litertlm.** { *; }
