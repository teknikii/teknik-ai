# Teknik Core on Android: the JNI shim that starts Node.js (nodejs-mobile's libnode.so) inside the app's :core process.
# desktop/scripts/android-setup.mjs copies this folder to app/src/main/cpp; desktop/scripts/android-core.mjs fetch puts
# libnode.so in app/src/main/jniLibs/<abi>/ and its headers in app/src/main/cpp/node-include. Built with
# ANDROID_STL=c++_shared (app/build.gradle.kts), so Gradle packages libc++_shared.so, which libnode.so needs.
cmake_minimum_required(VERSION 3.18)
project(teknikcore CXX)
set(CMAKE_CXX_STANDARD 17)
set(CMAKE_CXX_STANDARD_REQUIRED ON)

set(TEKNIK_LIBNODE ${CMAKE_CURRENT_SOURCE_DIR}/../jniLibs/${ANDROID_ABI}/libnode.so)
if(NOT EXISTS ${TEKNIK_LIBNODE})
  message(FATAL_ERROR "No ${TEKNIK_LIBNODE}: run `node scripts/android-core.mjs fetch` (from desktop/) after android:init")
endif()

add_library(libnode SHARED IMPORTED)
set_target_properties(libnode PROPERTIES IMPORTED_LOCATION ${TEKNIK_LIBNODE})

add_library(teknikcore SHARED teknik_core.cpp)
target_include_directories(teknikcore PRIVATE ${CMAKE_CURRENT_SOURCE_DIR}/node-include)
find_library(log-lib log)
target_link_libraries(teknikcore libnode ${log-lib})
