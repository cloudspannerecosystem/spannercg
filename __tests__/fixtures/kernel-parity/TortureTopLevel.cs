// Copyright 2026 Google LLC
//
// Use of this source code is governed by an MIT-style
// license that can be found in the LICENSE file or at
// https://opensource.org/licenses/MIT.

using System;

var builder = CreateBuilder(args);
Run(builder);
var w = new Widget();
DoWork(w);
int Helper(int x) => Compute(x);
Helper(3);

partial class Program
{
    static void Main2() { Console.WriteLine("hi"); }
}
