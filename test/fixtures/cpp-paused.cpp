#include <array>
#include <map>
#include <memory>
#include <optional>
#include <string>
#include <tuple>
#include <unordered_map>
#include <utility>
#include <variant>
#include <vector>
#include <list>
#include <forward_list>
#include <deque>
#include <set>
#include <unordered_set>
#include "cpp-classes.hpp"

std::string shortText = "hello";
static int scopeCounter = 13;
std::string longText(512, 'x');
std::string emptyText;
std::vector<int> numbers(300);
std::vector<int> emptyVector;
namespace telemetry {
std::vector<std::array<float, 3>> trend{{0.25f, 0.5f, 0.75f}, {1.25f, 1.5f, 1.75f}};
}
std::array<int, 3> fixed = {4, 5, 6};
std::pair<int, std::string> pairValue = {7, "pair"};
std::tuple<int, std::string> tupleValue = {8, "tuple"};
std::map<int, std::vector<int>> ordered = {{1, {11, 12}}, {2, {21}}};
std::unordered_map<int, std::string> unordered = {{3, "three"}, {4, "four"}};
std::map<std::string, int> keyedMap = {{"key", 61}};
std::unordered_map<std::string, int> keyedHash = {{"hash", 63}};
std::unique_ptr<int> uniqueValue = std::make_unique<int>(17);
std::shared_ptr<int> sharedValue = std::make_shared<int>(19);
std::weak_ptr<int> weakValue = sharedValue;
std::weak_ptr<int> expiredWeak;
std::list<int> linkedValues = {1, 2, 3};
std::forward_list<int> forwardValues = {4, 5, 6};
std::deque<int> dequeValues(260);
std::set<int> setValues = {3, 1, 2};
std::multiset<int> multiSetValues = {2, 1, 2};
std::multimap<int, int> multiMapValues = {{1, 10}, {1, 11}};
std::unordered_set<int> hashSetValues = {7, 8};
std::unordered_multiset<int> hashMultiSetValues = {7, 7, 8};
std::unordered_multimap<int, int> hashMultiMapValues = {{1, 20}, {1, 21}};
std::list<int> emptyList;
std::forward_list<int> emptyForward;
std::deque<int> emptyDeque;
std::set<int> emptySet;
std::unordered_set<int> emptyHashSet;
const std::shared_ptr<int> constOwner = std::make_shared<int>(41);
int rawValue = 7;
int &globalReference = rawValue;
int &&globalRvalueReference = static_cast<int &&>(rawValue);
const int &globalConstReference = rawValue;
std::list<int> &linkedReference = linkedValues;
const std::map<int, std::vector<int>> &mapReference = ordered;
int* const rawPointer = &rawValue;
struct RawOwner { int* pointer; };
const RawOwner rawOwner = {&rawValue};
const int* const readonlyRawPointer = &rawValue;
std::shared_ptr<const int> constPointee = std::make_shared<const int>(43);
std::unique_ptr<int> emptyPointer;
std::optional<int> present = 23;
std::optional<int> absent;
std::variant<int, std::string> choice = 29;
std::vector<bool> bits(205, true);
std::map<int, int> manyPairs;
std::map<int, int> emptyMap;
std::unordered_map<int, std::string> emptyHash;
std::shared_ptr<int> emptyShared;
std::array<int, 0> emptyArray;
std::tuple<> emptyTuple;
std::tuple<int, int, std::string> repeatedTuple = {1, 2, "three"};
std::string embeddedNul("a\0b", 3);
const std::vector<int> constNumbers = {1, 2};
using VectorAlias = std::vector<int>;
VectorAlias aliasNumbers = {31, 32};
using VectorPointer = VectorAlias *;
VectorPointer volatile vectorPointer = &aliasNumbers;
VectorPointer volatile &vectorPointerRef = vectorPointer;
VectorPointer const volatile &constVectorPointerRef = vectorPointer;
std::optional<std::vector<int>> nestedOptional = std::vector<int>{51, 52};

int reviewCounter = 100;
namespace app { int reviewTotal = 12; }
namespace { int reviewHidden = 13; }
struct ReviewPair { int x; };
extern "C" __attribute__((noinline)) void checkpoint(ReviewPair p = {22}, int reviewCounter = 7,
                                                      const int &localReference = rawValue) {
    asm volatile("" ::: "memory");
    (void)(app::reviewTotal + reviewHidden + localReference);
}

template <class T> __attribute__((noinline)) T twice(T value) {
    return value + value;
}

int main() {
    twice(1);
    twice(2.0);
    ReviewPair p = {11};
    { auto owner = std::make_shared<int>(9); expiredWeak = owner; }
    for (int index = 0; index < 260; ++index) dequeValues[index] = index;
    dequeValues.pop_front();
    for (int index = 0; index < 300; ++index) numbers[index] = index;
    for (int index = 0; index < 205; ++index) manyPairs.emplace(index, index + 10);
    bits[100] = false;
    checkpoint();
    numbers.push_back(300);
    numbers.erase(numbers.begin());
    choice = std::string("changed");
    checkpoint();
    return numbers[0] == 1 ? 0 : 1;
}
