# Teknik Core on the phone: the JNI shim (libteknikcore.so) calls CoreService.startNode by name.
-keepclasseswithmembernames class * { native <methods>; }
-keep class **.CoreService { *; }
