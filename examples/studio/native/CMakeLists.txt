cmake_minimum_required(VERSION 3.16)
project(parcel_manifest LANGUAGES CXX)
add_executable(manifest main.cpp)
target_compile_features(manifest PRIVATE cxx_std_17)
