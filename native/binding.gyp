{
  "targets": [
    {
      "target_name": "replace_file",
      "sources": ["replace_file.cc"],
      "defines": ["NAPI_VERSION=8"],
      "msvs_settings": {
        "VCCLCompilerTool": {
          "AdditionalOptions": ["/std:c++17"]
        }
      }
    }
  ]
}
